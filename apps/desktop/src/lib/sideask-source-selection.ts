export type AssistantSelection = { selectedText: string; selectedTextOccurrence?: number };

/** Durable message identity may own several display bubbles, in transcript order. */
export function sourceMessageBubbles(root: HTMLElement, messageId: string): HTMLElement[] {
  return [...new Set(Array.from(root.querySelectorAll<HTMLElement>("[data-message-id]"))
    .filter(node => node.dataset.messageId === messageId)
    .map(node => node.closest<HTMLElement>(".message-bubble") ?? node))];
}

/** Count overlapping matches identically when capturing and restoring a quote. */
function* sourceMatches(bubbles: readonly HTMLElement[], text: string) {
  for (const bubble of bubbles) {
    const content = bubble.textContent ?? "";
    for (let start = content.indexOf(text); start >= 0; start = content.indexOf(text, start + 1)) {
      yield { bubble, start };
    }
  }
}

export function selectedTextWithin(root: HTMLElement | null): AssistantSelection | undefined {
  if (!root || typeof window === "undefined") return undefined;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  // Anchor/focus remain reliable when Chromium promotes the range ancestor
  // while focus moves to the action button.
  if (!root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return undefined;
  const raw = selection.toString();
  const selectedText = raw.trim().slice(0, 1000);
  if (!selectedText) return undefined;
  const range = selection.getRangeAt(0);
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(".message-bubble"));
  const bubble = candidates.find(node => node.contains(range.commonAncestorContainer))
    ?? (candidates.length === 0 ? root : undefined);
  if (!bubble) return { selectedText };
  const prefix = document.createRange();
  prefix.selectNodeContents(bubble);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length + raw.length - raw.trimStart().length;
  const bubbles = bubble.dataset.messageId ? sourceMessageBubbles(root, bubble.dataset.messageId) : [bubble];
  let selectedTextOccurrence = 0;
  for (const match of sourceMatches(bubbles, selectedText)) {
    if (match.bubble === bubble && match.start === start) return { selectedText, selectedTextOccurrence };
    selectedTextOccurrence += 1;
  }
  return { selectedText };
}

export function findSourceTextRange(
  bubbles: readonly HTMLElement[], text: string, occurrence = 0,
): { bubble: HTMLElement; range: Range } | undefined {
  const needle = text.trim();
  if (!needle || typeof document === "undefined" || !Number.isSafeInteger(occurrence) || occurrence < 0) return undefined;
  let index = 0;
  for (const { bubble, start } of sourceMatches(bubbles, needle)) {
    if (index++ !== occurrence) continue;
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0;
    let current: Node | null;
    while ((current = walker.nextNode())) {
      const node = current as Text;
      const end = offset + node.length;
      if (start >= offset && start < end) range.setStart(node, start - offset);
      if (start + needle.length > offset && start + needle.length <= end) {
        range.setEnd(node, start + needle.length - offset);
        return { bubble, range };
      }
      offset = end;
    }
  }
  return undefined;
}
