export const MEMORY_CONFIRM_EVENT = "asterdesk:memory-confirm";
export type MemoryConfirmationTarget = { sessionId: string; candidateId: string };
export function openMemoryConfirmation(sessionId: string, candidateId: string): void {
  window.dispatchEvent(new CustomEvent<MemoryConfirmationTarget>(MEMORY_CONFIRM_EVENT, { detail: { sessionId, candidateId } }));
}
