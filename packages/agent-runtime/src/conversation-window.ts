type ConversationMessage = {
  id: string;
  role: string;
  steering?: boolean;
  parentToolCallId?: string;
  turnId?: string;
};

/** UI history windows only. Never use this to truncate the model context. */
export function conversationWindow(
  messages: readonly ConversationMessage[],
  before = messages.length,
  count = 10,
): { start: number; end: number } {
  if (!messages.length) return { start: 0, end: 0 };
  const starts = [0];
  const seenIds = new Set<string>();
  const seenTurns = new Set<string>();
  let first = true;
  messages.forEach((message, index) => {
    if (message.role !== "user" || message.steering || message.parentToolCallId || seenIds.has(message.id)) return;
    seenIds.add(message.id);
    if (message.turnId) {
      if (seenTurns.has(message.turnId)) return;
      seenTurns.add(message.turnId);
    }
    if (first) { first = false; return; }
    starts.push(index);
  });
  const requestedEnd = Math.max(0, Math.min(before, messages.length));
  const end = starts.find((start) => start >= requestedEnd) ?? messages.length;
  const boundaries = starts.filter((start) => start < end);
  return { start: boundaries[Math.max(0, boundaries.length - Math.max(1, Math.min(50, count)))] ?? 0, end };
}
