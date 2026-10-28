import { estimateRestoredContext, type RuntimeProviderConfig } from "@asterdesk/agent-runtime";

type Rpc = { call(method: string, params?: any): Promise<any> };
export function createContextStatusReader({ host, sidecar, resolveAgentRuntimeLaunch, logger }: {
  host: Rpc | null; sidecar: Rpc | null;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<{ modelId: string; sidecarParams: { provider: RuntimeProviderConfig } }>;
  logger: { app: (...args: any[]) => void };
}) {
  // Cold sessions have no Agent instance. Reconstruct only the requested session,
  // deduplicate concurrent UI reads, and never publish a cold estimate over live status.
  const coldContextReads = new Map<string, Promise<unknown>>();
  return async (sessionId: string) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const live: any = await sidecar.call("agent.getStatus", { sessionId });
    if (!host || !live?.status || live.status.isRunning || live.status.currentTurnId ||
        typeof live?.status?.contextTokens === "number") return live;
    const pending = coldContextReads.get(sessionId);
    if (pending) return await pending;
    const task = (async () => {
      try {
        const result: any = await host.call("session.getContext", { id: sessionId });
        const session = result?.session;
        if (!session) return live;
        const settings = await host.call("settings.get");
        const launch = await resolveAgentRuntimeLaunch(sessionId, session, settings, { mode: session.mode ?? "agent" });
        if (launch.sidecarParams.provider.extensionAgentKey) return live;
        const estimate = estimateRestoredContext(session.messages ?? [], session.compaction ?? undefined,
          launch.sidecarParams.provider);
        const current: any = await sidecar.call("agent.getStatus", { sessionId });
        if (!current?.status || current.status.isRunning || current.status.currentTurnId || typeof current?.status?.contextTokens === "number") return current;
        // If messages/settings changed during the read, don't associate stale numbers
        // with a new session fingerprint. The next status read can retry safely.
        const fresh: any = await host.call("session.get", { id: sessionId, summaryOnly: true });
        if (!fresh?.session || fresh.session.updatedAt !== session.updatedAt ||
            fresh.session.messageCount !== session.messageCount ||
            fresh.session.modelId !== session.modelId || fresh.session.providerId !== session.providerId ||
            fresh.session.thinkingLevel !== session.thinkingLevel) return current;
        return { ...current, status: { ...current.status, modelId: launch.modelId, ...estimate } };
      } catch (error) {
        logger.app("session", "warn", "cold context estimate unavailable", {
          sessionId, code: "CONTEXT_ESTIMATE_FAILED",
        });
        return live;
      }
    })();
    coldContextReads.set(sessionId, task);
    try { return await task; } finally { coldContextReads.delete(sessionId); }
  };
}
