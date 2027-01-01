import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextStrategy, ContextStrategyRequest, ContextStrategyScope } from "@asterdesk/plugin-sdk";
import { DEFAULT_CONTEXT_STRATEGY, pluginStrategyKey, TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS,
  type TrustedExtensionSpec } from "@asterdesk/shared";
import { backgroundCompactionLimit, type ContextBudget } from "./context-compaction-policy.js";
import { applyContextPlan, contextUnits } from "./context-plan.js";
import { nextStrategyGeneration, strategyContext, type StrategyLease } from "./context-strategy-state.js";
import type { RuntimeHost } from "./host-client.js";

export const STRATEGY_FAILURE_MESSAGE = "Context strategy failed or is unavailable; using native context management.";
// Shared by every coordinator in this sidecar. The embedding Host owns sourceGeneration.
let lastLeaseGeneration = 0;
type Registration = {
  spec: TrustedExtensionSpec; definition: ContextStrategy;
  api: Pick<ContextStrategyScope, "registerTool" | "on"> & { dispose(): void };
};

/** Ephemeral request projection. Native compaction and durable transcript ownership stay separate. */
export class ContextCoordinator {
  readonly id: string;
  private readonly registrations: Registration[] = [];
  private readonly lifetime = new AbortController();
  private readonly operations = new Set<AbortController>();
  private active?: Registration;
  private activating?: ContextStrategy;
  private prompt?: string;
  private sealed = false;
  private deactivation?: Promise<void>;
  private report: () => void = () => {};
  private readonly leaseId = randomUUID();
  private lease?: StrategyLease;
  private readonly fences = new Set<Promise<void>>();
  private operationGeneration = 0;

  constructor(id: string | undefined, private readonly host: RuntimeHost, private readonly sessionId: string,
    private readonly budgetFor: (messages: AgentMessage[]) => ContextBudget) {
    this.id = id ?? DEFAULT_CONTEXT_STRATEGY;
  }
  get selected() { return this.id !== DEFAULT_CONTEXT_STRATEGY; }
  matches(id?: string) { return this.id === (id ?? DEFAULT_CONTEXT_STRATEGY); }

  register(spec: TrustedExtensionSpec, definition: ContextStrategy, api: Registration["api"]) {
    if (this.sealed || this.lifetime.signal.aborted || spec.source !== "plugin" || !spec.pluginId || typeof definition?.project !== "function" ||
        !spec.contextStrategies?.some((item) => item.apiVersion === 1 && item.id === definition.id) ||
        (definition.activate !== undefined && typeof definition.activate !== "function") ||
        (definition.deactivate !== undefined && typeof definition.deactivate !== "function")) {
      throw new Error("Undeclared context strategy");
    }
    if (pluginStrategyKey(spec.pluginId, definition.id) === this.id) this.registrations.push({ spec, definition, api });
  }

  async activate(loaded: ReadonlyMap<string, unknown>, report: () => void) {
    if (this.sealed) return;
    this.sealed = true;
    this.report = report;
    if (!this.selected || this.lifetime.signal.aborted) return;
    const selected = this.registrations.filter((item) => loaded.has(item.spec.id));
    const registration = selected[0];
    if (!registration || selected.length !== 1) { report(); return; }
    try {
      await this.bounded(async (signal) => {
        const leaseGeneration = nextStrategyGeneration(lastLeaseGeneration);
        lastLeaseGeneration = leaseGeneration;
        const lease: StrategyLease = Object.freeze({ sessionId: this.sessionId, pluginId: registration.spec.pluginId!,
          strategyId: registration.definition.id, leaseId: this.leaseId, leaseGeneration });
        this.lease = lease;
        const opening = this.host.call<{ ok: true }>("contextStrategy.open", lease);
        // A late open must be closed again even if the initial close overtook it.
        const opened = opening.then(async (result) => {
          if (this.lifetime.signal.aborted) await this.fence("contextStrategy.close", lease);
          if (result?.ok !== true) throw new Error("Invalid context strategy lease");
        });
        await opened;
        signal.throwIfAborted();
        this.activating = registration.definition;
        const staged: Array<() => void> = [];
        let prompt: string | undefined;
        const scope: ContextStrategyScope = {
          signal: this.lifetime.signal,
          setPrompt: (text) => {
            signal.throwIfAborted();
            if (typeof text !== "string" || Buffer.byteLength(text) > 8192) throw new Error("Invalid context prompt");
            prompt = text;
          },
          registerTool: (tool) => {
            signal.throwIfAborted();
            staged.push(() => registration.api.registerTool({ ...tool, execute: async (id, args, stop) => {
              this.lifetime.signal.throwIfAborted();
              try { return await this.bounded((operation) => tool.execute(id, args, operation), stop); }
              catch { throw new Error(STRATEGY_FAILURE_MESSAGE); }
            } }));
          },
          on: (event, handler) => {
            signal.throwIfAborted();
            staged.push(() => registration.api.on(event, (payload, context) => {
              if (this.lifetime.signal.aborted || this.active !== registration) return;
              return this.bounded(async () => handler(payload, context)).catch(() => {
                if (!this.lifetime.signal.aborted) this.report();
              });
            }));
          },
        };
        await registration.definition.activate?.(scope);
        signal.throwIfAborted();
        for (const install of staged) install();
        this.prompt = prompt;
      });
      this.lifetime.signal.throwIfAborted();
      this.active = registration;
    } catch {
      if (!this.lifetime.signal.aborted) report();
      await this.dispose();
    }
  }

  cancel() { for (const operation of this.operations) operation.abort(); }

  /** Synchronously revoke scope capabilities before awaiting any teardown. */
  dispose(): Promise<void> {
    if (this.deactivation) return this.deactivation;
    this.lifetime.abort();
    this.cancel();
    for (const registration of this.registrations) registration.api.dispose();
    this.active = undefined;
    this.prompt = undefined;
    const definition = this.activating;
    this.activating = undefined;
    const closing = this.lease ? this.fence("contextStrategy.close", this.lease) : Promise.resolve();
    this.deactivation = Promise.all([
      closing, ...this.fences,
      this.bounded(async () => { await definition?.deactivate?.(); }, undefined, true),
    ]).then(() => {}, () => { this.report(); });
    return this.deactivation;
  }

  async project(messages: AgentMessage[], signal?: AbortSignal, reason: "request" | "requested" = "request", activeTaskStart = 0): Promise<AgentMessage[] | undefined> {
    signal?.throwIfAborted();
    if (!this.selected) return undefined;
    const registration = this.active;
    if (!registration) { this.report(); return undefined; }
    if (!this.lease) { this.report(); return undefined; }
    const operationGeneration = nextStrategyGeneration(this.operationGeneration);
    this.operationGeneration = operationGeneration;
    const identity = Object.freeze({ ...this.lease, operationId: randomUUID(), operationGeneration });
    let fencing: Promise<void> | undefined;
    const cancel = () => { fencing ??= this.fence("contextStrategy.cancel", identity); };
    try {
      return await this.bounded(async (operation) => {
        operation.addEventListener("abort", cancel, { once: true });
        operation.throwIfAborted();
        const begun = this.host.call("contextStrategy.begin", identity);
        // Cancel once more if a delayed begin completed after the first fence.
        await begun.then(async () => { if (operation.aborted) await this.fence("contextStrategy.cancel", identity); });
        operation.throwIfAborted();
        const units = contextUnits(messages, activeTaskStart);
        if (units.length > 4096) throw new Error("Context strategy entry limit exceeded");
        const budget = this.budgetFor(messages);
        let remaining = 2 * 1024 * 1024;
        const request: ContextStrategyRequest = {
          reason, entries: units.map(({ view }) => {
            const text = view.text.slice(0, remaining);
            remaining -= text.length;
            return Object.freeze({ ...view, text });
          }), budget: { tokens: budget.tokens, hardLimit: budget.hardLimit, compactAt: backgroundCompactionLimit(budget) },
        };
        const resources = await strategyContext(this.host, identity, operation);
        const plan = structuredClone(await registration.definition.project(request, resources.context));
        operation.throwIfAborted();
        const projected = applyContextPlan(units, plan);
        if (reason === "requested" && !plan.operations.length) throw new Error("Empty requested context plan");
        if (this.prompt) {
          const index = projected.findIndex((message) => message.role !== "system");
          if (index >= 0) projected.splice(index, 0, { role: "user", timestamp: projected[index]!.timestamp,
            content: `Context strategy guidance (plugin):\n${JSON.stringify(this.prompt)}` });
        }
        const finalBudget = this.budgetFor(projected);
        if (!Number.isFinite(finalBudget.tokens) || finalBudget.tokens >= finalBudget.hardLimit) {
          throw new Error("Context strategy exceeded request budget");
        }
        const staged = resources.stage();
        operation.throwIfAborted();
        await this.host.call(staged.values ? "contextStrategy.write" : "contextStrategy.validate", staged);
        operation.throwIfAborted();
        return projected;
      }, signal);
    } catch {
      signal?.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      this.report();
      return undefined;
    } finally {
      cancel();
      await fencing;
      signal?.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
    }
  }

  /** Dispatch synchronously, observe immediately, and bound the acknowledgement wait. */
  private fence(method: "contextStrategy.cancel" | "contextStrategy.close", identity: StrategyLease): Promise<void> {
    let call: Promise<unknown>;
    try { call = this.host.call(method, identity); }
    catch { call = Promise.reject(new Error(STRATEGY_FAILURE_MESSAGE)); }
    const pending = this.bounded(async () => { await call; }, undefined, true)
      .catch(() => { this.report(); throw new Error(STRATEGY_FAILURE_MESSAGE); });
    this.fences.add(pending);
    void pending.then(() => this.fences.delete(pending), () => this.fences.delete(pending));
    return pending;
  }

  private async bounded<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, teardown = false): Promise<T> {
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : []),
      ...(teardown ? [] : [this.lifetime.signal])]);
    combined.throwIfAborted();
    if (!teardown) this.operations.add(controller);
    let rejectAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = () => reject(combined.reason);
      combined.addEventListener("abort", rejectAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(new Error("Context strategy timed out")), TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS);
    try { return await Promise.race([Promise.resolve().then(() => { combined.throwIfAborted(); return run(combined); }), aborted]); }
    finally {
      clearTimeout(timer);
      if (rejectAbort) combined.removeEventListener("abort", rejectAbort);
      this.operations.delete(controller);
      controller.abort();
    }
  }
}
