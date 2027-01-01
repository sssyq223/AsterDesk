import { closeResources, startResources, type ExpertResources, type ExpertResourceOptions, type ResourceLease } from "./expert-resources";
import { randomUUID } from "node:crypto";
import { readWorkspaceFile, workspaceAccess, type ExpertWorkspace } from "./expert-workspace";
import { ExpertRoleLease } from "./expert-roles";
import { join } from "node:path";
import type { ExpertCheckSurface, ExpertDeliveryCheck, SessionExpertBinding } from "@asterdesk/shared";
import { ExpertConfirmations } from "./expert-confirmations";
import { ExpertDelivery } from "./expert-delivery";
import type { HostProcess } from "../host-process";

type Host = Pick<HostProcess, "call">;
type Child = Pick<Electron.UtilityProcess, "postMessage" | "on" | "kill">;
type Tool = {
  name: string;
  description: string;
  risk?: "low" | "medium" | "high";
  schema?: Record<string, unknown>;
  planSafeActions?: string[];
};
export type ExpertAdmission = {
  binding: SessionExpertBinding;
  prompt: string;
  execution?: { entry: string; privateTools: Tool[]; checks?: ExpertDeliveryCheck[]; workspace?: ExpertWorkspace };
  resources?: ExpertResources;
};

type Lease = ResourceLease & { mode: string; surfaces: ExpertCheckSurface[]; delivery?: ExpertDelivery; turnId: string; roles: ExpertRoleLease; closing: boolean; tail: Promise<void> };
type Instance = {
  child?: Child;
  host: Host;
  sessionId: string;
  expert: ExpertAdmission;
  mode: string;
  lease?: Lease;
  timer?: NodeJS.Timeout;
  pending?: { id: string; settle: (error?: Error, result?: unknown) => void };
  retiring?: Promise<void>;
  requests: number;
  workspace?: Awaited<ReturnType<typeof workspaceAccess>>;
};

function spawnExpert(): Child {
  // Resolve Electron only when launching an executable expert, never for a prompt.
  const { utilityProcess } = require("electron") as typeof import("electron");
  const env: Record<string, string> = { NODE_ENV: "production" };
  for (const key of ["SystemRoot", "windir", "TEMP", "TMP", "TMPDIR", "LANG"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return utilityProcess.fork(join(__dirname, "expert-host-process.js"), [], {
    serviceName: "AsterDesk session expert", stdio: "ignore", env,
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameExecution(a: ExpertAdmission, b: ExpertAdmission | null) {
  return !!b && b.binding?.pluginId === a.binding.pluginId &&
    b.binding.expertId === a.binding.expertId && b.binding.boundVersion === a.binding.boundVersion &&
    JSON.stringify(a.execution) === JSON.stringify(b.execution) && JSON.stringify(a.resources) === JSON.stringify(b.resources);
}

/** Main owns all identities. Neither a model argument nor child IPC selects a session or host method. */
export class ExpertSupervisor {
  readonly confirmations = new ExpertConfirmations();
  private readonly instances = new Map<string, Instance>();
  private stopped = false;
  private readonly removing = new Set<string>();
  private readonly waiting = new Map<string, string>();

  private readonly spawn: () => Child;
  private readonly idleMs: number;
  private readonly executionMs: number;
  private resourceOptions?: ExpertResourceOptions;

  constructor(spawn: () => Child = spawnExpert, idleMs = 300_000, executionMs = 60_000, resourceOptions?: ExpertResourceOptions) {
    this.spawn = spawn;
    this.idleMs = idleMs;
    this.executionMs = executionMs;
    this.resourceOptions = resourceOptions;
  }

  configureResources(options: ExpertResourceOptions) { this.resourceOptions = options; }

  private owns(item: Instance) { return this.instances.get(item.sessionId) === item; }

  private destroy(item: Instance, error: Error, exited = false) {
    if (!this.owns(item)) return;
    this.instances.delete(item.sessionId);
    clearTimeout(item.timer);
    if (item.lease) {
      this.confirmations.cancel(item.sessionId, item.lease.turnId);
      closeResources(item.lease);
    }
    item.lease = undefined;
    if (!exited && item.pending) {
      try { item.child?.postMessage({ cancel: item.pending.id }); }
      catch { /* A broken channel still requires hard termination. */ }
    }
    item.pending?.settle(error);
    if (!exited) item.child?.kill();
  }

  private async broker(item: Instance, request: Record<string, unknown>) {
    const { requestId, method, params } = request;
    if (typeof requestId !== "string" || !requestId || requestId.length > 128 || !this.owns(item)) return;
    const reply = (body: object) => {
      if (this.owns(item)) item.child?.postMessage({ requestId, ...body });
    };
    if (!record(params) || item.requests >= 64 || typeof method !== "string" ||
      !["read", "batch", "list", "readFile", "writeFile", "deleteFile", "readWorkspaceFile"].includes(method)) {
      reply({ error: "Invalid expert state request" });
      return;
    }
    item.requests++;
    try {
      if (method === "readWorkspaceFile") {
        const { lease, workspace, pending } = item;
        if (!lease || !workspace || !pending || params.commandId !== pending.id) throw new Error("Invalid workspace request");
        await this.authorize(item, lease);
        if (item.pending !== pending) throw new Error("Expert command expired");
        const text = await readWorkspaceFile(workspace, params.relativePath);
        await this.authorize(item, lease);
        if (item.pending !== pending) throw new Error("Expert command expired");
        reply({ result: { text } });
        return;
      }
      const scope = { sessionId: item.sessionId, binding: item.expert.binding };
      const result = method === "read"
        ? await item.host.call("experts.state.read", { ...scope, key: params.key })
        : method === "list" ? await item.host.call("experts.state.list", scope)
        : method === "readFile" ? await item.host.call("experts.state.readFile", { ...scope, name: params.name })
        : method === "writeFile" ? await item.host.call("experts.state.writeFile", { ...scope, name: params.name, content: params.content })
        : method === "deleteFile" ? await item.host.call("experts.state.deleteFile", { ...scope, name: params.name })
        : await item.host.call("experts.state.batch", { ...scope, changes: params.changes });
      reply({ result });
    } catch (error) {
      reply({ error: method === "readWorkspaceFile" ? "Expert workspace read denied"
        : error instanceof Error ? error.message : "Expert state request failed" });
    } finally {
      item.requests--;
    }
  }

  private receive(item: Instance, message: unknown) {
    if (!this.owns(item) || !record(message)) return;
    if (message.requestId !== undefined) {
      void this.broker(item, message).catch(() => this.destroy(item, new Error("Expert state channel closed")));
      return;
    }
    const pending = item.pending;
    if (!pending || message.id !== pending.id) return;
    if (typeof message.error === "string") pending.settle(new Error(message.error));
    else pending.settle(undefined, message.result);
  }

  private request(item: Instance, method: string, params: object, timeout: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.owns(item) || !item.child || item.pending) throw new Error("Expert process unavailable");
      const id = randomUUID();
      const timer = setTimeout(() => this.destroy(item, new Error(`Expert ${method} timed out`)), timeout);
      item.pending = { id, settle: (error, result) => {
        clearTimeout(timer);
        item.pending = undefined;
        if (error) reject(error);
        else if (!record(result) || (method === "execute" ? typeof result.text !== "string" : result.ok !== true)) {
          reject(new Error("Invalid expert response"));
        } else resolve(result);
      } };
      try { item.child.postMessage({ id, method, params }); }
      catch { this.destroy(item, new Error("Expert process channel closed")); }
    });
  }

  private enqueue<T>(lease: Lease, run: () => Promise<T>): Promise<T> {
    const result = lease.tail.then(run);
    lease.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async authorize(item: Instance, lease: Lease) {
    const live = () => this.owns(item) && item.lease === lease && !lease.closing;
    if (!live()) throw new Error("Expert session closed");
    try {
      const resources = lease.mode !== "agent" || !!item.expert.resources;
      const { expert } = await item.host.call<{ expert: ExpertAdmission | null }>(resources ? "experts.resources" : "experts.forTurn", {
        sessionId: item.sessionId, ...(resources ? { binding: item.expert.binding, turnId: lease.turnId } : {}),
      });
      if (!live() || !sameExecution(item.expert, expert)) throw new Error("Expert authorization changed");
    } catch {
      if (live()) this.destroy(item, new Error("Expert authorization lost"));
      throw new Error("Expert authorization unavailable");
    }
  }

  async begin(host: Host, sessionId: string, turnId: string, expert: ExpertAdmission | undefined, mode: string = "agent", approvedGoalExecution = false) {
    if (!expert || (!expert.execution && !expert.resources)) {
      await this.release(sessionId);
      return expert;
    }
    const surfaces: ExpertCheckSurface[] = mode === "plan" ? ["planDraft"] : mode === "goal" ? ["planDraft", "goalStage"]
      : approvedGoalExecution ? ["delivery", "goalStage"] : ["delivery"];
    const checks = expert.execution?.checks?.filter(check => check.appliesTo.some(surface => surfaces.includes(surface)));
    if (mode !== "agent" && (!checks?.length || (mode !== "plan" && mode !== "goal"))) {
      await this.release(sessionId);
      return { binding: expert.binding, prompt: expert.prompt };
    }
    const entry = expert.execution?.entry;
    const privateTools = mode === "agent" ? expert.execution?.privateTools ?? [] : [];
    if ((expert.execution && !entry) || !Array.isArray(privateTools) || !turnId || this.stopped) throw new Error("Invalid expert launch");
    const existing = this.instances.get(sessionId);
    if (existing?.retiring) {
      if (this.waiting.has(sessionId)) throw new Error("Expert session busy");
      this.waiting.set(sessionId, turnId);
      await existing.retiring;
      if (this.waiting.get(sessionId) !== turnId) throw new Error("Expert launch cancelled");
      this.waiting.delete(sessionId);
    }
    let item = this.instances.get(sessionId);
    if (item?.lease) throw new Error("Expert session busy");
    if (item && (item.host !== host || item.mode !== mode || !sameExecution(item.expert, expert))) {
      this.destroy(item, new Error("Expert binding changed"));
      item = undefined;
    }
    if (this.stopped) throw new Error("Expert service stopped");
    if (this.removing.has(expert.binding.pluginId)) throw new Error("Expert plugin removal in progress");
    const activate = !item;
    if (!item) {
      const child = entry ? this.spawn() : undefined;
      const created: Instance = { child, host, sessionId, expert, mode, requests: 0 };
      this.instances.set(sessionId, created);
      child?.on("message", message => this.receive(created, message));
      child?.on("error", () => this.destroy(created, new Error("Expert process failure")));
      child?.on("exit", code => this.destroy(created, new Error(`Expert process exited (${code})`), true));
      item = created;
    }
    clearTimeout(item.timer);
    const lease: Lease = { turnId, mode, surfaces, roles: new ExpertRoleLease(mode === "agent" ? expert.resources : undefined, privateTools), closing: false, tail: Promise.resolve(), clients: [], mcpTools: new Map() };
    if (checks?.length) lease.delivery = new ExpertDelivery();
    item.lease = lease;
    try {
      if (activate && entry && expert.execution?.workspace) {
        item.workspace = await workspaceAccess(expert.execution.workspace, this.resourceOptions?.protectedPaths);
      }
      await this.authorize(item, lease);
      if (activate && entry) await this.request(item, "activate", {
        ...(item.workspace ? { workspacePath: item.workspace.root } : {}),
        entry, sessionId, binding: expert.binding, tools: privateTools.map(tool => tool.name),
        ...(checks?.length ? { checks: checks.map(check => check.id) } : {}),
      }, 10_000);
      if (!this.owns(item) || item.lease !== lease || lease.closing) throw new Error("Expert launch cancelled");
      if (mode !== "agent") {
        await this.authorize(item, lease);
        return { binding: expert.binding, prompt: expert.prompt, invocationId: lease.roles.project([], lease).invocationId, checks };
      }
      const mcpTools = await startResources(expert.binding, expert.resources, lease, this.resourceOptions, () => this.authorize(item, lease));
      if (mcpTools.some(tool => privateTools.some(js => js.name === tool.name))) throw new Error("Conflicting expert tool name");
      return { binding: expert.binding, prompt: expert.prompt, ...lease.roles.project(mcpTools, lease), ...(checks?.length ? { checks } : {}) };
    } catch (error) {
      this.destroy(item, new Error("Expert launch failed"));
      throw error;
    }
  }

  async checkDelivery(host: Host, turnId: string | undefined, method: string, params: Record<string, unknown>) {
    const { sessionId, invocationId } = params;
    const item = typeof sessionId === "string" ? this.instances.get(sessionId) : undefined;
    const lease = item?.lease;
    const checks = item?.expert.execution?.checks;
    const delivery = lease?.delivery;
    if (!item || !lease || !checks || !delivery || lease.closing || item.host !== host || lease.turnId !== turnId ||
        lease.roles.get(invocationId)?.role !== "main") throw new Error("Expert delivery unavailable");
    const authorize = () => this.authorize(item, lease);
    if (method === "experts.confirmations.request") {
      await authorize();
      const surface = params.surface ?? "delivery";
      if ((surface !== "delivery" && surface !== "planDraft" && surface !== "goalStage") || !lease.surfaces.includes(surface)) throw new Error("EXPERT_CHECK_FAILED");
      const reply = await delivery.confirm(turnId, params, (checkId, candidateDigest, confirmation) =>
        this.confirmations.request(host, { sessionId: item.sessionId, turnId, binding: item.expert.binding,
          checkId, candidateDigest, confirmation }, authorize), surface);
      await authorize();
      return reply;
    }
    if (method !== "experts.beforeTurnFinish") throw new Error("Expert delivery unavailable");
    if (!record(params.context) || !lease.surfaces.includes(params.context.surface as ExpertCheckSurface)) throw new Error("EXPERT_CHECK_FAILED");
    this.confirmations.assertSteerable(item.sessionId, turnId);
    return this.enqueue(lease, async () => {
      await authorize();
      const decision = await delivery.check(item.sessionId, turnId, checks, params.context, async (context, timeout) => {
        try { return await this.request(item, "check", { context }, timeout); }
        catch { throw new Error("EXPERT_CHECK_FAILED"); }
      });
      await authorize();
      return decision;
    });
  }

  async execute(host: Host, turnId: string | undefined, params: Record<string, unknown>) {
    const { sessionId, invocationId, name, args, toolCallId } = params;
    const item = typeof sessionId === "string" && this.instances.get(sessionId);
    const lease = item && item.lease;
    const invocation = lease && lease.roles.get(invocationId);
    if (!item || !lease || lease.mode !== "agent" || !invocation || lease.closing || item.host !== host || lease.turnId !== turnId ||
        typeof toolCallId !== "string" || !toolCallId.trim() || !record(args) || !lease.roles.allowsTool(invocation, name, lease)) {
      throw new Error("Expert tool unavailable");
    }
    return this.enqueue(lease, async () => {
      await this.authorize(item, lease);
      const mcp = typeof name === "string" ? lease.mcpTools.get(name) : undefined;
      const approval = await host.call<{ ok: boolean }>("experts.approveTool", {
        sessionId, binding: item.expert.binding, name: mcp?.approvalName ?? name, args, turnId, toolCallId,
        ...(invocation.role === "main" ? {} : { role: invocation.role }),
      }).catch(() => {
        if (mcp && this.owns(item) && item.lease === lease) this.destroy(item, new Error("Expert approval failed"));
        throw new Error("Expert tool not approved");
      });
      if (!this.owns(item) || item.lease !== lease || lease.closing || approval?.ok !== true) {
        if (mcp && this.owns(item) && item.lease === lease) this.destroy(item, new Error("Expert approval denied"));
        throw new Error("Expert tool not approved");
      }
      await this.authorize(item, lease);
      let result: unknown;
      if (mcp) {
        try {
          const response = await mcp.client.callTool(mcp.tool, args);
          result = { text: JSON.stringify(response) };
        } catch {
          if (this.owns(item) && item.lease === lease && !lease.closing) this.destroy(item, new Error("Private MCP call failed"));
          throw new Error("Private MCP call failed");
        }
      } else result = await this.request(item, "execute", { name, args }, this.executionMs);
      await this.authorize(item, lease);
      if (!record(result) || typeof result.text !== "string" || Buffer.byteLength(result.text) > 1_048_576) {
        throw new Error("Invalid or oversized expert result");
      }
      return { text: result.text };
    });
  }

  async readSkill(host: Host, sessionId: string, turnId: string | undefined, args: Record<string, unknown>) {
    const item = this.instances.get(sessionId), lease = item?.lease;
    const invocation = lease?.roles.get(args.expertInvocationId);
    if (!item || !lease || lease.mode !== "agent" || !invocation || lease.closing || item.host !== host || lease.turnId !== turnId ||
        !lease.roles.allowsSkill(invocation, args.id)) throw new Error("Expert skill unavailable");
    await this.authorize(item, lease);
    try {
      const { skill } = await host.call<{ skill: { id: string; name: string; body: string } }>("experts.readSkill", {
        sessionId, binding: item.expert.binding, turnId, id: args.id,
        ...(invocation.role === "main" ? {} : { role: invocation.role }),
      });
      await this.authorize(item, lease);
      if (!skill || typeof skill.body !== "string" || skill.id !== args.id) throw new Error("Invalid expert skill response");
      return skill;
    } catch {
      if (this.owns(item) && item.lease === lease && !lease.closing) this.destroy(item, new Error("Expert skill unavailable"));
      throw new Error("Expert skill unavailable");
    }
  }

  abort(sessionId: string, turnId: string) {
    if (this.waiting.get(sessionId) === turnId) this.waiting.delete(sessionId);
    const item = this.instances.get(sessionId);
    if (item?.lease?.turnId === turnId) this.destroy(item, new Error("Expert invocation cancelled"));
  }

  async finish(sessionId: string, turnId: string, completed: boolean) {
    if (this.waiting.get(sessionId) === turnId) this.waiting.delete(sessionId);
    const item = this.instances.get(sessionId);
    const lease = item?.lease;
    if (!item || !lease || lease.turnId !== turnId || lease.closing) return;
    lease.closing = true;
    this.confirmations.cancel(sessionId, turnId);
    if (!completed || item.pending) return this.abort(sessionId, turnId);
    try {
      closeResources(lease);
      if (item.child) await this.request(item, "flush", {}, 5_000);
      if (!this.owns(item)) return;
      item.lease = undefined;
      item.timer = setTimeout(() => {
        if (this.owns(item) && !item.lease) void this.release(sessionId);
      }, this.idleMs);
      item.timer.unref();
    } catch (error) {
      this.destroy(item, new Error("Expert state flush failed"));
      throw error;
    }
  }

  async release(sessionId: string) {
    this.waiting.delete(sessionId);
    const item = this.instances.get(sessionId);
    if (!item) return;
    if (item.retiring) return item.retiring;
    clearTimeout(item.timer);
    if (item.lease) {
      item.lease.closing = true;
      this.confirmations.cancel(sessionId, item.lease.turnId);
      closeResources(item.lease);
    }
    if (!item.child) return this.destroy(item, new Error("Expert session closed"));
    if (item.pending) return this.destroy(item, new Error("Expert session closed"));
    item.retiring = this.request(item, "deactivate", {}, 3_000).then(() => undefined, () => {
      console.warn("Expert deactivation or state flush failed");
    }).finally(() => this.destroy(item, new Error("Expert session closed")));
    return item.retiring;
  }

  // Keep admission closed across both resident unload and the host registry change.
  async duringPluginRemoval<T>(pluginId: string, remove: () => Promise<T>): Promise<T> {
    if (this.removing.has(pluginId)) throw new Error("Plugin removal in progress");
    this.removing.add(pluginId);
    try {
      return await remove();
    } finally {
      this.removing.delete(pluginId);
    }
  }

  async releasePlugin(pluginId: string) {
    await Promise.all([...this.instances.values()].filter(item => item.expert.binding.pluginId === pluginId)
      .map(item => this.release(item.sessionId)));
  }

  async releaseAll() {
    await Promise.all([...this.instances.keys()].map(id => this.release(id)));
  }

  async shutdown() {
    this.stopped = true;
    await this.releaseAll();
  }
}

export const expertProcesses = new ExpertSupervisor();
