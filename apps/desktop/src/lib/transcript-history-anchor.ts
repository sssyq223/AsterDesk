export type HistoryAnchor = { messageId: string; offset: number };

/** Capture a real visible row, not total scrollHeight (which includes the live tail). */
export function captureHistoryAnchor(scroller: HTMLElement): HistoryAnchor | null {
  const top = scroller.getBoundingClientRect().top;
  for (const row of Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]"))) {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= top || rect.top >= top + scroller.clientHeight) continue;
    const messageId = row.dataset.messageId;
    if (messageId) return { messageId, offset: rect.top - top };
  }
  return null;
}

/** Return false only when the anchor was removed (e.g. an authoritative rewrite). */
export function restoreHistoryAnchor(scroller: HTMLElement, anchor: HistoryAnchor): boolean {
  const row = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]"))
    .find((candidate) => candidate.dataset.messageId === anchor.messageId);
  if (!row) return false;
  const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
  if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  return true;
}
