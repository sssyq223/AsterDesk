import type { AppState } from "../app-state";

type ManualCompactionState = Pick<AppState, "manualCompactions" | "sessionCompactions">;

const settledManualCompactions = new WeakMap<object, Map<string, number>>();

export function recordSettledManualCompaction(runtime: object, sessionId: string, at: number): void {
  let bySession = settledManualCompactions.get(runtime);
  if (!bySession) {
    bySession = new Map();
    settledManualCompactions.set(runtime, bySession);
  }
  bySession.set(sessionId, Math.max(bySession.get(sessionId) ?? 0, at));
}

export function settledManualCompactionAt(runtime: object, sessionId: string): number | undefined {
  return settledManualCompactions.get(runtime)?.get(sessionId);
}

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
  const ownsPendingMark = (mark: NonNullable<typeof marks>[number]) =>
    mark.id === owner.compactionId && (mark.phase === "running" || mark.phase === "prepared");
  const hasPendingMark = marks?.some(ownsPendingMark);
  return {
    manualCompactions,
    ...(hasPendingMark ? {
      sessionCompactions: {
        ...state.sessionCompactions,
        [sessionId]: marks.map(mark => ownsPendingMark(mark)
          ? { ...mark, phase, preview: undefined }
          : mark),
      },
    } : {}),
  };
}
