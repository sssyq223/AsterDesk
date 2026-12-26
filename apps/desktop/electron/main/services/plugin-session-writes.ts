import type { HostProcess } from "../host-process";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { AgentSidecar } from "../agent-sidecar";
import type { HistoryMethod } from "../plugin-session-history-access";

export type SessionWrite = (
  pluginId: string, input: Record<string, unknown>, authorize: () => void,
) => Promise<unknown>;
type Mutation = Exclude<HistoryMethod, "list" | "get" | "listMessages">;
export type SessionWriteCoordination = {
  acquire: (id: string) => Promise<() => void>;
  busy: (id: string) => boolean;
  outbox: Pick<PersistenceOutbox, "assertRecoveryReady" | "size" | "flush">;
};
type Dependencies = SessionWriteCoordination & {
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  invalidate: (id: string, deleted: boolean) => void;
  notify: (event: { reason: string; pluginId: string; sessionId: string }) => void;
  cleanupFailed: (id: string) => void;
};

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** Keep the operation lock through context disposal so the next turn cannot reuse old history. */
export function createPluginSessionWrites(deps: Dependencies): Record<Mutation, SessionWrite> {
  const bind = (method: Mutation): SessionWrite => async (pluginId, input, authorize) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) fail("INVALID_PARAMS", "Session ID required");
    const host = deps.getHost();
    if (!host) fail("UNSUPPORTED", "Host unavailable");
    const check = () => {
      authorize();
      if (deps.getHost() !== host) fail("CONFLICT", "Session host changed");
      if (deps.busy(sessionId)) fail("TURN_RUNNING", "Session is running or settling");
    };
    const reason = `plugin.session.${method}`;
    if (method === "rename" && input.scope !== "all") {
      // Legacy import titles are independent of the live transcript.
      authorize();
      const result = await host.call<{ updated: boolean }>(reason, { ...input, pluginId, sessionId });
      if (result.updated) deps.notify({ reason, pluginId, sessionId });
      return result;
    }
    check();
    const release = await deps.acquire(sessionId);
    try {
      check();
      if (method !== "rename") {
        await deps.outbox.assertRecoveryReady();
        if (deps.outbox.size(sessionId)) await deps.outbox.flush(deps.getHost);
        check();
        if (deps.outbox.size(sessionId)) fail("CONFLICT", "Session persistence is pending");
      }
      const result = await host.call<Record<string, unknown>>(reason, { ...input, pluginId, sessionId });
      const changed = method === "rename" ? result.updated === true
        : method === "appendMessage" ? result.inserted === true
        : method === "replaceMessages" ? typeof result.messageCount === "number"
        : method === "truncateFrom" ? Number(result.discardedCount) > 0 : result.deleted === true;
      if (changed) {
        if (method !== "rename") {
          const deleted = method === "delete";
          const sidecar = deps.getSidecar();
          // A post-commit cleanup error must not turn a committed append into a retry.
          try { deps.invalidate(sessionId, deleted); } catch { deps.cleanupFailed(sessionId); }
          if (sidecar) {
            try {
              sidecar.clearProjectInstructionRoot(sessionId);
              sidecar.clearVendorAuthBindings(sessionId);
              await sidecar.call("agent.disposeSession", { sessionId });
            } catch { deps.cleanupFailed(sessionId); }
          }
        }
        deps.notify({ reason, pluginId, sessionId });
      }
      return method === "appendMessage" ? { messageId: result.messageId } : result;
    } finally {
      release();
    }
  };
  return {
    rename: bind("rename"), delete: bind("delete"), appendMessage: bind("appendMessage"),
    replaceMessages: bind("replaceMessages"), deleteMessage: bind("deleteMessage"), truncateFrom: bind("truncateFrom"),
  };
}
