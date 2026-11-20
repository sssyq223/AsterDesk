import type { ManualContinuationCandidate, ManualContinuationCandidates, ManualContinuationConfirmation, ManualContinuationRequest } from "@asterdesk/shared";
export type HandbackState = {
  open: boolean; pending: boolean; failed: boolean; sent: boolean;
  loaded: boolean; candidates: ManualContinuationCandidate[]; selected?: string;
};
type Dependencies = {
  activeSession: () => string | undefined;
  read: (request: ManualContinuationRequest) => Promise<ManualContinuationCandidates>;
  send: (request: ManualContinuationConfirmation) => Promise<unknown>;
  changed: (state: HandbackState) => void;
};
/** One explicit preview/selection/confirmation lifecycle; stale reads never adopt. */
export function createManualContinuationFlow(request: ManualContinuationRequest, deps: Dependencies) {
  let state: HandbackState = { open: false, pending: false, failed: false, sent: false, loaded: false, candidates: [] };
  let generation = 0, disposed = false;
  const current = (ticket: number) => !disposed && generation === ticket && deps.activeSession() === request.expectedSourceSessionId;
  const publish = (patch: Partial<HandbackState>) => { state = { ...state, ...patch }; deps.changed(state); };
  return {
    async open() {
      if (state.pending || disposed || deps.activeSession() !== request.expectedSourceSessionId) return;
      const ticket = ++generation;
      publish({ open: true, pending: true, failed: false, loaded: false, selected: undefined, candidates: [] });
      try {
        const result = await deps.read(request);
        if (current(ticket)) publish({ candidates: result.candidates, loaded: true, sent: result.alreadySent });
      } catch { if (current(ticket)) publish({ failed: true }); }
      finally { if (current(ticket)) publish({ pending: false }); }
    },
    select(id: string) {
      if (!state.pending && !state.sent && state.candidates.some(c => c.reportMessageId === id)) publish({ selected: id, failed: false });
    },
    async confirm() {
      const candidate = state.candidates.find(c => c.reportMessageId === state.selected);
      if (!candidate || state.pending || state.sent || !state.open || disposed || deps.activeSession() !== request.expectedSourceSessionId) return;
      const ticket = ++generation;
      publish({ pending: true, failed: false });
      try {
        const { report: _, ...identity } = candidate;
        await deps.send({ ...request, ...identity, confirmation: true });
        if (current(ticket)) publish({ sent: true });
      } catch { if (current(ticket)) publish({ failed: true }); }
      finally { if (current(ticket)) publish({ pending: false }); }
    },
    close() { if (!state.pending) { ++generation; publish({ open: false }); } },
    resume() { disposed = false; },
    dispose() { disposed = true; ++generation; },
  };
}