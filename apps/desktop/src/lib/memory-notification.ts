export const MEMORY_CONFIRM_EVENT = "asterdesk:memory-confirm";
export type MemoryConfirmationTarget = {
  sessionId: string;
  candidateId?: string;
  initialQuery?: string;
};

export function openMemoryConfirmation(sessionId: string, candidateId: string): void {
  window.dispatchEvent(
    new CustomEvent<MemoryConfirmationTarget>(MEMORY_CONFIRM_EVENT, {
      detail: { sessionId, candidateId },
    }),
  );
}

export function openMemoryViewer(
  sessionId: string,
  options?: { candidateId?: string; initialQuery?: string },
): void {
  window.dispatchEvent(
    new CustomEvent<MemoryConfirmationTarget>(MEMORY_CONFIRM_EVENT, {
      detail: {
        sessionId,
        candidateId: options?.candidateId,
        initialQuery: options?.initialQuery,
      },
    }),
  );
}
