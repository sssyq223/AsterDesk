import { ErrorCodes } from "@asterdesk/shared";
import {
  AgentSidecar, type AgentSidecarOptions, type LocalToolHandler,
  type ProjectInstructionResolver, type VendorAuthResolver,
  type TrustedExtensionSidecarBridge, type SidecarHostLink,
  type SidecarNotificationHandler,
} from "./agent-sidecar.js";
import type { AssistantSessionResolver } from "./assistant-host-policy.js";
import type { ProcessExitHandler } from "./host-process.js";

export type SessionSidecarExit = Parameters<ProcessExitHandler>[0] & {
  /** null denotes the sessionless discovery/control process. */
  sessionId: string | null;
};
type Worker = {
  transport: AgentSidecar;
  ready: Promise<unknown>;
  pending: number;
  cancellation: number;
  lastUsed: number;
  closing?: Promise<void>;
  taskProgressActivation?: Record<string, unknown>;
};
const NATIVE_PREFIX = "native-pi:";
const START_METHODS = new Set(["agent.prompt", "agent.continue", "agent.executeApprovedPlan", "agent.compact"]);
const IDLE_MS = 5 * 60_000;

/**
 * One real stdio process per session, plus one process for sessionless discovery.
 * The facade keeps host bindings/configuration, never prompts or tool requests.
 * A failed request is never replayed; only a later caller can create a worker.
 */
export class SessionSidecarPool {
  private workers = new Map<string | null, Worker>();
  private handlers = new Set<SidecarNotificationHandler>();
  private exitHandlers = new Set<(info: SessionSidecarExit) => void>();
  private bindings = new Map<string, (sidecar: AgentSidecar) => void>();
  private roots = new Map<string, string | undefined>();
  private auth = new Map<string, ReadonlyArray<{ providerId: string }>>();
  private configuration: Record<string, unknown> = {};
  private taskProgressActivation?: Record<string, unknown>;
  private host?: SidecarHostLink;
  private unsubscribeHostExit?: () => void;
  private disposed = false;
  private disposal?: Promise<void>;
  private timer: ReturnType<typeof setInterval>;

  constructor(private readonly options: AgentSidecarOptions) {
    this.timer = setInterval(() => {
      void this.reapIdleWorkers().catch((error: unknown) => {
        options.onStderr(`[session-sidecar] idle cleanup failed: ${String(error)}\n`);
      });
    }, 60_000);
    this.timer.unref();
  }

  onNotification(handler: SidecarNotificationHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Each exit names only the worker's owner; the pool itself stays available. */
  onExit(handler: (info: SessionSidecarExit) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  private bind(key: string, apply: (sidecar: AgentSidecar) => void): void {
    this.bindings.set(key, apply);
    for (const worker of this.workers.values()) apply(worker.transport);
  }
  setAssistantSessionResolver(resolve: AssistantSessionResolver): void {
    this.bind("assistant", (s) => s.setAssistantSessionResolver(resolve));
  }
  setLocalTool(name: string, handler: LocalToolHandler): void {
    this.bind(`tool:${name}`, (s) => s.setLocalTool(name, handler));
  }
  setProjectInstructionResolver(resolve: ProjectInstructionResolver): void {
    this.bind("instructions", (s) => s.setProjectInstructionResolver(resolve));
  }
  setExpertToolHandler(handler: (params: Record<string, unknown>, method?: string) => Promise<unknown>): void {
    this.bind("expert-tools", s => s.setExpertToolHandler(handler));
  }

  setPluginModelContextReader(read: (params: Record<string, unknown>) => Promise<unknown>): void {
    this.bind("model-context", s => s.setPluginModelContextReader(read));
  }
  setSystemProxyResolver(resolve: (url: string) => Promise<string>): void {
    this.bind("system-proxy", (s) => s.setSystemProxyResolver(resolve));
  }
  setVendorAuthResolver(resolve: VendorAuthResolver): void {
    this.bind("auth", (s) => s.setVendorAuthResolver(resolve));
  }
  setTrustedExtensionBridge(bridge: TrustedExtensionSidecarBridge): void {
    this.bind("extensions", (s) => s.setTrustedExtensionBridge(bridge));
  }
  setSubagentModelResolver(resolve: (key: string) => Promise<unknown>): void {
    this.bind("subagent", (s) => s.setSubagentModelResolver(resolve));
  }
  setProjectInstructionRoot(sessionId: string, projectPath?: string): void {
    const id = sessionId.trim();
    if (!id) return;
    this.roots.set(id, projectPath?.trim() || undefined);
    this.workers.get(id)?.transport.setProjectInstructionRoot(id, projectPath);
  }
  clearProjectInstructionRoot(sessionId: string): void {
    const id = sessionId.trim();
    this.roots.delete(id);
    this.workers.get(id)?.transport.clearProjectInstructionRoot(id);
  }
  setVendorAuthBindings(sessionId: string, bindings: ReadonlyArray<{ providerId: string }>): void {
    const id = sessionId.trim();
    if (!id) return;
    if (bindings.length) this.auth.set(id, bindings.map((b) => ({ providerId: b.providerId })));
    else this.auth.delete(id);
    this.workers.get(id)?.transport.setVendorAuthBindings(id, bindings);
  }
  /** Never create a worker or carry a live grant across worker replacement. */
  stageVendorAuthBinding(sessionId: string, providerId: string, target: { turnId: string; version: number }): () => void {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.closing) return () => {};
    return worker.transport.stageVendorAuthBinding(sessionId, providerId, target);
  }
  clearVendorAuthBindings(sessionId: string): void {
    this.setVendorAuthBindings(sessionId, []);
  }
  setHost(host: SidecarHostLink): void {
    if (this.disposed) return;
    this.unsubscribeHostExit?.();
    this.host = host;
    this.unsubscribeHostExit = host.onExit(() => {
      if (this.host === host) this.host = undefined;
    });
    for (const worker of this.workers.values()) worker.transport.setHost(host);
  }

  private current(key: string | null, worker: Worker): boolean {
    return !this.disposed && this.workers.get(key) === worker;
  }

  private async applyTaskProgressActivation(key: string | null, worker: Worker): Promise<void> {
    let activation = this.taskProgressActivation;
    while (activation && this.current(key, worker) && worker.taskProgressActivation !== activation) {
      await worker.transport.call("agent.setTaskProgressEnabled", activation);
      worker.taskProgressActivation = activation;
      activation = this.taskProgressActivation;
    }
  }

  private rehydrateWorker(key: string | null, worker: Worker, apply: () => Promise<unknown>): Promise<unknown> {
    // Reserve before awaiting initialization or an in-flight idle release.
    worker.pending++;
    worker.lastUsed = Date.now();
    const closing = worker.closing;
    worker.ready = worker.ready.then(async () => {
      await closing;
      if (this.current(key, worker)) return apply();
    }).catch(async (error: unknown) => {
      if (this.current(key, worker)) {
        this.workers.delete(key);
        for (const handler of this.exitHandlers) handler({ sessionId: key, code: null, signal: null, intentional: false });
      }
      await worker.transport.dispose();
      throw error;
    });
    return worker.ready.finally(() => { worker.pending--; worker.lastUsed = Date.now(); });
  }

  private createWorker(key: string | null): Worker {
    if (this.disposed) throw poolUnavailableError("agent sidecar pool disposed", false);
    const transport = new AgentSidecar({ ...this.options, sessionId: key });
    const worker: Worker = {
      transport, ready: Promise.resolve(), pending: 0, cancellation: 0, lastUsed: Date.now(),
    };
    this.workers.set(key, worker);
    for (const apply of this.bindings.values()) apply(transport);
    if (key !== null) {
      if (this.roots.has(key)) transport.setProjectInstructionRoot(key, this.roots.get(key));
      transport.setVendorAuthBindings(key, this.auth.get(key) ?? []);
    }
    if (this.host) transport.setHost(this.host);
    transport.onNotification((method, params) => {
      if (!this.current(key, worker)) return;
      const sessionId = record(params).sessionId;
      if (sessionId !== undefined && sessionId !== key) return;
      // Session notifications must identify their owner, even between turns.
      if (method === "agent.status") {
        const statusId = record(record(params).status).sessionId;
        if (key === null || (statusId ?? sessionId) !== key) return;
      } else if (method === "agent.event" || method === "native.agent.event" ||
                 method === "subagent.status" || method === "subagent.deliveriesReady") {
        if (key === null || sessionId !== key) return;
      }
      for (const handler of this.handlers) handler(method, params);
    });
    transport.onExit((info) => {
      if (!this.current(key, worker)) return;
      this.workers.delete(key);
      for (const handler of this.exitHandlers) handler({ ...info, sessionId: key });
      // A broken stdin can close the transport before the OS process exits.
      void transport.dispose();
    });
    worker.ready = transport.call("sidecar.configure", this.configuration).then(async () => {
      // Native IDs are discovered from canonical JSONL, never copied to Host DB.
      // Each native worker needs its own discovery index before opening an ID.
      if (key?.startsWith(NATIVE_PREFIX)) await transport.call("native.session.list");
      await this.applyTaskProgressActivation(key, worker);
    }).catch(async (error: unknown) => {
      if (this.current(key, worker)) {
        this.workers.delete(key);
        for (const handler of this.exitHandlers) handler({ sessionId: key, code: null, signal: null, intentional: false });
      }
      await transport.dispose();
      throw error;
    });
    // A configuration-only startup may have no request awaiting it yet.
    void worker.ready.catch(() => undefined);
    return worker;
  }

  async call<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    if (this.disposed) throw poolUnavailableError("agent sidecar pool disposed", false);
    if (method === "sidecar.configure") {
      this.configuration = { ...this.configuration, ...record(params) };
      if (!this.workers.size) {
        await this.createWorker(null).ready;
      } else {
        const configuration = this.configuration;
        await Promise.all([...this.workers].map(([key, worker]) =>
          this.rehydrateWorker(key, worker, () => worker.transport.call(method, configuration))));
      }
      return { ok: true, mode: "host-proxy" } as T;
    }
    const input = record(params);
    if (method === "agent.setTaskProgressEnabled" && input.sessionId === undefined) {
      this.taskProgressActivation = { ...input };
      await Promise.all([...this.workers].map(([key, worker]) =>
        this.rehydrateWorker(key, worker, () => this.applyTaskProgressActivation(key, worker))));
      return { ok: true } as T;
    }
    const key = typeof input.sessionId === "string" && input.sessionId
      ? input.sessionId
      : method.startsWith("native.session.") && typeof input.id === "string" && input.id
        ? input.id : null;
    let worker = this.workers.get(key);
    // Report polling should not revive or reserve a closing worker.
    if (method === "agent.pendingSubagentReports") {
      if (!key || !worker) return { ready: false, token: "" } as T;
      if (worker.closing) {
        await worker.closing;
        return this.call<T>(method, params);
      }
    }
    // A prediction only consumes a live snapshot; it cannot restore a session.
    if (method === "agent.predictNextMessage" && (!key || !worker || worker.closing)) return { text: "" } as T;
    if (worker?.closing) {
      // A new request revokes an idle release, but waits for its reply before
      // dispatching. If the child already released its runtime it restores it.
      worker.pending++;
      worker.lastUsed = Date.now();
      try { await worker.closing; }
      finally { worker.pending--; }
      return this.call<T>(method, params);
    }
    if (method === "agent.disposeSession") {
      this.roots.delete(String(key));
      this.auth.delete(String(key));
      if (!worker) return { ok: true } as T;
      const owned = worker;
      owned.cancellation++;
      owned.closing = (async () => {
        try {
          await owned.ready;
          if (this.current(key, owned)) await owned.transport.call(method, params);
        } finally {
          if (this.workers.get(key) === owned) this.workers.delete(key);
          await owned.transport.dispose();
        }
      })();
      await owned.closing;
      return { ok: true } as T;
    }
    if (!worker && method === "agent.configureModel") throw new Error("No active turn for model selection");
    // Status/cancellation polling must not accumulate empty processes.
    if (!worker && key !== null) {
      if (method === "agent.getStatus") return { status: { sessionId: key, isRunning: false, pendingToolConfirmations: 0 } } as T;
      if (method === "agent.abort") {
        if (!input.turnId && !key.startsWith(NATIVE_PREFIX)) await this.host?.call("plans.abort", { sessionId: key });
        return { ok: true } as T;
      }
      if (method === "agent.stop" || method === "agent.retryNow") return { requested: false } as T;
      if (method === "asktool.resolve") throw Object.assign(new Error("runtime not found for asktool request"), { data: { errorCode: "ASKTOOL_NOT_FOUND" } });
      if (method === "agent.steer" || method === "agent.steeringContext") throw Object.assign(new Error("No active turn to steer"), { data: { errorCode: "TURN_NOT_FOUND" } });
    }
    worker ??= this.createWorker(key);
    const owned = worker;
    if (method === "agent.abort") owned.cancellation++;
    const cancellation = owned.cancellation;
    owned.pending++;
    try {
      // Settings can extend readiness while initialization is still pending.
      let ready: Promise<unknown>;
      do {
        ready = owned.ready;
        await ready;
      } while (ready !== owned.ready);
      if (!this.current(key, owned)) throw poolUnavailableError("agent sidecar is unavailable", true);
      if (START_METHODS.has(method) && (owned.closing || cancellation !== owned.cancellation)) {
        throw new Error("agent request cancelled before dispatch");
      }
      return await owned.transport.call<T>(method, params);
    } finally {
      owned.pending--;
      if (method !== "agent.getStatus" && method !== "agent.pendingSubagentReports" && method !== "sidecar.health") {
        owned.lastUsed = Date.now();
      }
    }
  }

  /** Idle age is only a candidate filter. The child atomically checks lifecycle safety. */
  async reapIdleWorkers(now = Date.now()): Promise<void> {
    await Promise.all([...this.workers].map(async ([key, worker]) => {
      if (key === null || worker.pending || worker.closing || now - worker.lastUsed < IDLE_MS) return;
      worker.closing = (async () => {
        try {
          await worker.ready;
          if (!this.current(key, worker) || worker.pending) return;
          const result = await worker.transport.call<{ released: boolean }>("sidecar.releaseIdleSession", { sessionId: key });
          if (result.released && this.current(key, worker) && !worker.pending) {
            this.workers.delete(key);
            await worker.transport.dispose();
          }
        } finally {
          worker.closing = undefined;
        }
      })();
      await worker.closing;
    }));
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    clearInterval(this.timer);
    this.unsubscribeHostExit?.();
    this.host = undefined;
    const workers = [...this.workers.values()];
    this.workers.clear();
    this.handlers.clear();
    this.exitHandlers.clear();
    this.bindings.clear();
    this.roots.clear();
    this.auth.clear();
    this.taskProgressActivation = undefined;
    this.disposal = Promise.all(workers.map((worker) => worker.transport.dispose())).then(() => undefined);
    return this.disposal;
  }
}

function poolUnavailableError(message: string, retriable: boolean): Error & { errorCode: string; data: { errorCode: string; retriable: boolean } } {
  return Object.assign(new Error(message), {
    errorCode: ErrorCodes.AGENT_UNAVAILABLE,
    data: { errorCode: ErrorCodes.AGENT_UNAVAILABLE, retriable },
  });
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}
