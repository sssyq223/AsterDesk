import { IPC, type ManualContinuationRequest, type ManualContinuationConfirmation } from "@asterdesk/shared";
import type { IpcRegistrar } from "./types";

type Host = { call<T>(method: string, input: Record<string, unknown>): Promise<T> };
type Dependencies = {
  registrar: IpcRegistrar;
  getHost: () => Host | null;
  getViewingSessionId: () => string | null;
  drain: () => Promise<void>;
  onChanged: () => void;
};

/** Event-only: never registered with internal/plugin invokes or remote control. */
export function registerManualContinuationIpc(deps: Dependencies): void {
  for (const [channel, confirm] of [
    [IPC.invoke.manualContinuationCandidates, false],
    [IPC.invoke.manualContinuationConfirm, true],
  ] as const) {
    deps.registrar.handleWithEvent(channel, async (event, raw: unknown) => {
      deps.registrar.assertMainWindowSender(event);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID_ARGUMENT: receipt required");
      const data = raw as Record<string, unknown>;
      const keys = ["expectedSourceSessionId", "workerSessionId", "originalMessageId", "originalTurnId",
        ...(confirm ? ["reportTurnId", "reportMessageId", "reportDigest", "confirmation"] : [])];
      if (Object.keys(data).some(key => !keys.includes(key))) throw new Error("INVALID_ARGUMENT: unexpected field");
      for (const key of keys.filter(key => key !== "confirmation")) {
        if (key === "originalTurnId" && data[key] === null) continue;
        if (typeof data[key] !== "string" || !data[key] || data[key].length > 256) throw new Error("INVALID_ARGUMENT: receipt identity required");
      }
      if (confirm && data.confirmation !== true) throw new Error("PERMISSION_DENIED: explicit confirmation required");
      const source = deps.getViewingSessionId();
      if (!source || source !== data.expectedSourceSessionId) throw new Error("CONFLICT: active session changed");
      const host = deps.getHost();
      if (!host) throw new Error("host unavailable");
      const { expectedSourceSessionId: _, ...receipt } = data as ManualContinuationRequest | ManualContinuationConfirmation;
      // Source authority comes only from Electron's active renderer context.
      const result = await host.call(`session.collaboration.continuation.${confirm ? "confirm" : "candidates"}`, {
        ...receipt, sourceSessionId: source,
      });
      if (confirm) {
        deps.onChanged();
        // Durable Host callback remains retryable if normal outbox admission fails.
        await deps.drain();
      }
      if (deps.getHost() !== host || deps.getViewingSessionId() !== source) throw new Error("CONFLICT: active session changed");
      return result;
    });
  }
}