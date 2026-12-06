import type { AppState } from "../app-state";

type ManualCompactionState = Pick<AppState, "manualCompactions" | "sessionCompactions">;

/** Release one admission and stop only the progress row owned by that request. */
export function releaseManualCompaction(
  state: ManualCompactionState,
  sessionId: string,
  phase: "failed" | "interrupted",
): Partial<ManualCompactionState> {
  const owner = state.manualCompactions[sessionId];
  if (!owner) return {};
  const manualCompactions = { ...state.manualCompactions };
  delete manualCompactions[sessionId];
  const marks = state.sessionCompactions[sessionId];
  const hasRunningMark = marks?.some(mark => mark.id === owner.compactionId && mark.phase === "running");
  return {
    manualCompactions,
    ...(hasRunningMark ? {
      sessionCompactions: {
        ...state.sessionCompactions,
        [sessionId]: marks.map(mark => mark.id === owner.compactionId && mark.phase === "running"
          ? { ...mark, phase }
          : mark),
      },
    } : {}),
  };
}
