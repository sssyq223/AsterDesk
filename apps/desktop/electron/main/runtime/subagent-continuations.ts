import type { AgentPromptRequest, SessionSummary } from "@asterdesk/shared";
import type { AgentHostBridge } from "../agent-host-bridge";

// Neither marker can be provided by serialized callers.
const localPrompts = new WeakSet<object>();
const continuations = new WeakMap<object, Continuation>();

export function markLocalUserPrompt(request: unknown): void {
  if (request && typeof request === "object") localPrompts.add(request);
}

export function isLocalUserPrompt(request: AgentPromptRequest): boolean {
  return localPrompts.has(request);
}

export function continuationFor(request: AgentPromptRequest): Continuation | undefined {
  return continuations.get(request);
}

type Scope = { identity: string; permissionMode: AgentPromptRequest["permissionMode"] };

export function continuationScope(
  request: AgentPromptRequest,
  session: SessionSummary,
  settings: { defaultMode?: string; defaultPermissionMode?: string },
): Scope | null {
  const id = request.sessionId;
  if (!id.trim() || id !== session.id || id.startsWith("remote:") || id.startsWith("native-pi:") ||
      (session.source !== undefined && session.source !== "desktop")) return null;
  return {
    identity: JSON.stringify([id, session.projectPath, session.mode ?? settings.defaultMode ?? "agent",
      session.permissionMode, settings.defaultPermissionMode]),
    permissionMode: request.permissionMode,
  };
}

const STALE = "SUBAGENT_CONTINUATION_STALE";
export function isStaleContinuation(error: unknown): boolean {
  const e = error as { errorCode?: string; code?: string; message?: string; data?: { errorCode?: string } } | null;
  return [e?.errorCode, e?.code, e?.message, e?.data?.errorCode].includes(STALE);
}

interface Continuation {
  token: string;
  current(): boolean;
  check(scope?: Scope | null): void;
  dispatch(turnId: string): void;
}

interface Wakeup {
  bridge: Pick<AgentHostBridge, "invoke" | "channels" | "agentHost" | "isSessionBusy">;
  current(): boolean;
  busy(): boolean;
  pending(): Promise<{ ready: boolean; token: string }>;
  warn(): void;
}

interface Owner {
  scope: Scope;
  automaticTurn?: string;
  timer?: ReturnType<typeof setTimeout>;
  probing: boolean;
  dirty: boolean;
}

/** One owner per managed session and worker. Replacement invalidates even a
 * probe already awaiting RPC or durable turn admission. No report enters Main. */
export class SubagentContinuations {
  private readonly owners = new Map<string, Owner>();
  private disposed = false;

  arm(id: string, scope: Scope | null): void {
    this.cancel(id);
    if (!this.disposed && scope) this.owners.set(id, { scope, probing: false, dirty: false });
  }

  owns(id: string, turnId: string): boolean {
    return this.owners.get(id)?.automaticTurn === turnId;
  }

  cancel(id: string): void {
    const owner = this.owners.get(id);
    if (owner?.timer) clearTimeout(owner.timer);
    this.owners.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.owners.keys()) this.cancel(id);
  }

  ready(id: string, wake: Wakeup): void {
    const owner = this.owners.get(id);
    if (!owner || owner.timer) return;
    if (owner.probing) {
      owner.dirty = true;
      return;
    }
    // Give interactive sends and the agent-host queue priority.
    owner.timer = setTimeout(() => {
      owner.timer = undefined;
      void this.probe(id, owner, wake);
    }, 250);
    owner.timer.unref();
  }

  private async probe(id: string, owner: Owner, wake: Wakeup): Promise<void> {
    const { bridge } = wake;
    const current = () => this.owners.get(id) === owner && wake.current();
    const queued = () => bridge.agentHost.queueEntries(id).length > 0;
    const busy = () => wake.busy() || bridge.isSessionBusy?.(id) || queued();
    owner.probing = true;
    try {
      if (!current()) return;
      if (busy()) {
        owner.dirty = true;
        return;
      }
      const reports = await wake.pending();
      if (!current() || reports?.ready !== true || typeof reports.token !== "string" || !reports.token) return;
      if (busy()) {
        owner.dirty = true;
        return;
      }
      const request: AgentPromptRequest = {
        sessionId: id, content: "Review the completed subagent reports.",
        ...(owner.scope.permissionMode ? { permissionMode: owner.scope.permissionMode } : {}),
      };
      continuations.set(request, {
        token: reports.token,
        current,
        check(scope = owner.scope) {
          if (!current() || scope?.identity !== owner.scope.identity) throw new Error(STALE);
          if (busy()) {
            owner.dirty = true;
            throw new Error(STALE);
          }
        },
        dispatch(turnId) {
          if (!current() || queued()) throw new Error(STALE);
          owner.automaticTurn = turnId;
        },
      });
      await bridge.invoke(bridge.channels.agentPrompt, [request]);
    } catch (error) {
      if (current() && !isStaleContinuation(error)) {
        const code = (error as { errorCode?: string } | null)?.errorCode;
        if (code === "AGENT_BUSY" || code === "APP_DEGRADED") owner.dirty = true;
        else wake.warn();
      }
    } finally {
      owner.probing = false;
      if (current() && owner.dirty) {
        owner.dirty = false;
        this.ready(id, wake);
      }
    }
  }
}
