import type { AgentEventEnvelope } from "@asterdesk/shared";
import type { Logger } from "../logger";

type Snapshot = {
  contextUnits?: number;
  windowUnits?: number;
  generation?: number;
  durableUnits?: number;
  requestUnits?: number;
};
type State = { snapshot?: Snapshot; startedAt?: number; background?: boolean; awaitingStatus?: boolean };

/** Metadata only. All *Units fields are token counts (the logger redacts token-named keys). */
export function createCompactionDiagnostics(logger: Pick<Logger, "app">) {
  const states = new Map<string, State>();
  return (envelope: AgentEventEnvelope): void => {
    try {
      const event = envelope.event;
      if (event.type !== "status" && event.type !== "compaction_start" && event.type !== "compaction_end") return;
      const key = JSON.stringify([envelope.sessionId, envelope.parentToolCallId ?? null]);
      const state = states.get(key) ?? {};
      states.delete(key);
      states.set(key, state);
      // Bound metadata retention across closed and delegated sessions.
      if (states.size > 128) states.delete(states.keys().next().value!);
      const fields = {
        sessionId: envelope.sessionId,
        turnId: envelope.turnId,
        parentToolCallId: envelope.parentToolCallId,
      };
      if (event.type === "status") {
        const s = event.status;
        state.snapshot = {
          contextUnits: s.contextTokens,
          windowUnits: s.contextWindow,
          generation: s.contextGeneration,
          durableUnits: s.contextDiagnostics?.durableTokens,
          requestUnits: s.contextDiagnostics?.requestTokens,
        };
        if (state.awaitingStatus) {
          state.awaitingStatus = false;
          logger.app("diagnostics", "info", "compaction occupancy after result", {
            ...fields, event: "context.compaction.status",
            data: { diagnosticVersion: 1, ...state.snapshot },
          });
        }
        return;
      }
      if (event.type === "compaction_start") {
        state.startedAt = envelope.ts;
        state.background = event.background === true;
        state.awaitingStatus = false;
        logger.app("diagnostics", "info", "context compaction started", {
          ...fields, event: "context.compaction.start",
          data: { diagnosticVersion: 1, reason: event.reason, background: state.background, ...state.snapshot,
              reconstruction: event.diagnostics && {
                historyEntries: event.diagnostics.historyEntries,
                contextMessages: event.diagnostics.contextMessages,
                checkpointId: event.diagnostics.checkpointId,
                checkpointAttached: event.diagnostics.checkpointAttached,
                boundaryFound: event.diagnostics.boundaryFound,
                contextUnits: event.diagnostics.contextUnits,
                hardLimitUnits: event.diagnostics.hardLimitUnits,
                headroomUnits: event.diagnostics.headroomUnits,
                keepRecentUnits: event.diagnostics.keepRecentUnits,
              } },
        });
        return;
      }
      logger.app("diagnostics", event.ok ? "info" : "warn", "context compaction result", {
        ...fields, event: "context.compaction.end", code: event.error?.code,
        data: {
          diagnosticVersion: 1, reason: event.reason, ok: event.ok,
          background: state.background,
          elapsedMs: state.startedAt === undefined ? undefined : Math.max(0, envelope.ts - state.startedAt),
          beforeUnits: event.tokensBefore, willRetry: event.willRetry,
          fallback: event.fallback, failureMessage: event.error?.message,
          checkpointId: event.mark?.id, throughMessageId: event.mark?.throughMessageId,
          installedGeneration: event.mark?.generation, summarized: event.mark?.summarized,
          summaryUnits: event.mark?.summaryTokens,
          lastObserved: state.snapshot,
        },
      });
      state.startedAt = undefined;
      state.background = undefined;
      state.awaitingStatus = true;
    } catch {
      // Diagnostics must never interrupt event persistence or turn finalization.
    }
  };
}
