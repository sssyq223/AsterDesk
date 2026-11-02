import { estimateRestoredContext } from "@asterdesk/agent-runtime";
import type { createSessionLaunchRuntime } from "./session-launch";

type EstimateStage = "history" | "settings" | "model_metadata" | "estimate" | "live_status" | "fingerprint";
const diagnosticCodes = new Set(["HOST_UNAVAILABLE", "MODEL_NOT_CONFIGURED", "RPC_TIMEOUT"]);
function diagnosticCode(error: unknown): string {
  const code = error && typeof error === "object" && "errorCode" in error ? error.errorCode : undefined;
  return typeof code === "string" && diagnosticCodes.has(code) ? code : "CONTEXT_ESTIMATE_FAILED";
}

type Rpc = { call(method: string, params?: any): Promise<any> };
// IPC handlers re-read the live host/sidecar on every call, so this reader must
// too. Passing the values once captured `null` at registration time and made
// every cold read throw "sidecar unavailable", which is why a freshly opened
// session showed no context share until a prompt produced live status.
type RpcSource = Rpc | null | (() => Rpc | null);
const resolveRpc = (source: RpcSource): Rpc | null =>
  typeof source === "function" ? source() : source;
export function createContextStatusReader({ host, sidecar, resolveContextProvider, logger }: {
  host: RpcSource; sidecar: RpcSource;
  resolveContextProvider: ReturnType<typeof createSessionLaunchRuntime>["resolveContextProvider"];
  logger: { app: (...args: any[]) => void };
}) {
  let runtime: {
    hostRpc: Rpc | null; sidecarRpc: Rpc | null;
    reads: Map<string, Promise<unknown>>;
    coldContextReads: Map<string, Promise<unknown>>;
  } | undefined;
  // Cold sessions have no Agent instance. Reconstruct only the requested session,
  // deduplicate concurrent UI reads, and never publish a cold estimate over live status.
  const readStatus = async (sessionId: string, hostRpc: Rpc | null, sidecarRpc: Rpc,
    coldContextReads: Map<string, Promise<unknown>>) => {
    const live: any = await sidecarRpc.call("agent.getStatus", { sessionId });
    if (!hostRpc || !live?.status || live.status.isRunning || live.status.currentTurnId ||
        typeof live?.status?.contextTokens === "number") return live;
    const pending = coldContextReads.get(sessionId);
    if (pending) return await pending;
    const task = (async () => {
      let stage: EstimateStage = "history";
      try {
        const result: any = await hostRpc.call("session.getContext", { id: sessionId });
        const session = result?.session;
        if (!session) return live;
        stage = "settings";
        const settings = await hostRpc.call("settings.get");
        stage = "model_metadata";
        const provider = await resolveContextProvider(session, settings);
        if (!provider || provider.extensionAgentKey) return live;
        stage = "estimate";
        const estimate = estimateRestoredContext(session.messages ?? [], session.compaction ?? undefined, provider);
        stage = "live_status";
        const current: any = await sidecarRpc.call("agent.getStatus", { sessionId });
        if (!current?.status || current.status.isRunning || current.status.currentTurnId || typeof current?.status?.contextTokens === "number") return current;
        // If messages/settings changed during the read, don't associate stale numbers
        // with a new session fingerprint. The next status read can retry safely.
        stage = "fingerprint";
        const fresh: any = await hostRpc.call("session.get", { id: sessionId, summaryOnly: true });
        if (!fresh?.session || fresh.session.updatedAt !== session.updatedAt ||
            fresh.session.messageCount !== session.messageCount ||
            fresh.session.modelId !== session.modelId || fresh.session.providerId !== session.providerId ||
            fresh.session.thinkingLevel !== session.thinkingLevel) return current;
        return { ...current, status: { ...current.status, modelId: provider.modelId, ...estimate } };
      } catch (error) {
        logger.app("session", "warn", "cold context estimate unavailable", {
          event: `context.estimate.${stage}`, code: diagnosticCode(error),
        });
        return live;
      }
    })();
    coldContextReads.set(sessionId, task);
    try { return await task; } finally {
      if (coldContextReads.get(sessionId) === task) coldContextReads.delete(sessionId);
    }
  };
  return async (sessionId: string) => {
    const hostRpc = resolveRpc(host);
    const sidecarRpc = resolveRpc(sidecar);
    // A new backend identity owns fresh in-flight maps. Old reads retain their
    // own maps and cannot publish into or clean up the replacement runtime.
    if (!runtime || runtime.hostRpc !== hostRpc || runtime.sidecarRpc !== sidecarRpc) {
      runtime = { hostRpc, sidecarRpc, reads: new Map(), coldContextReads: new Map() };
    }
    if (!sidecarRpc) throw new Error("sidecar unavailable");
    const { reads, coldContextReads } = runtime;
    const pending = reads.get(sessionId);
    if (pending) return await pending;
    // Include the first status RPC, not just the subsequent cold reconstruction.
    const task = readStatus(sessionId, hostRpc, sidecarRpc, coldContextReads);
    reads.set(sessionId, task);
    try { return await task; } finally {
      if (reads.get(sessionId) === task) reads.delete(sessionId);
    }
  };
}
