/** Ignore synthetic test timestamps (< 2000-01-01T00:00:00Z) and non-finite values. */
const MIN_VALID_TIMESTAMP_MS = 946_684_800_000;
const LEADING_STAMP_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\](?:\s|$)/;

/** Format a Unix ms timestamp in host local time as `[YYYY-MM-DD HH:mm]`. */
export function formatMessageTimestamp(timestamp: number): string | undefined {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < MIN_VALID_TIMESTAMP_MS) {
    return undefined;
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `[${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}]`;
}

/**
 * Attach each user message's immutable creation timestamp when projecting
 * messages for the LLM. Run before `convertToLlm` so only real `role === "user"`
 * turns receive a timestamp (and synthetic compaction/custom messages keep
 * their own framing). Because each message keeps its original creation
 * timestamp, historical prefixes stay byte-identical across turns and never
 * invalidate prompt caching. Input messages and arrays are never mutated.
 */
export function stampUserMessagesForLlm<T extends { role: string }>(
  messages: T[],
  format: (timestamp: number) => string | undefined = formatMessageTimestamp,
): T[] {
  return messages.map((message) => {
    if (message.role !== "user") return message;
    const userMessage = message as T & { timestamp?: unknown; content?: unknown };
    if (typeof userMessage.timestamp !== "number") return message;
    const stamp = format(userMessage.timestamp);
    if (!stamp) return message;
    const { content } = userMessage;
    if (typeof content === "string") {
      if (LEADING_STAMP_RE.test(content)) return message;
      return {
        ...message,
        content: content.length > 0 ? `${stamp}\n${content}` : stamp,
      };
    }
    if (!Array.isArray(content)) return message;
    const firstTextIndex = content.findIndex(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    );
    if (firstTextIndex === -1) {
      return {
        ...message,
        content: [{ type: "text" as const, text: stamp }, ...content],
      };
    }
    const firstText = content[firstTextIndex] as { type: "text"; text: string };
    if (LEADING_STAMP_RE.test(firstText.text)) return message;
    const nextContent = content.slice();
    nextContent[firstTextIndex] = {
      ...firstText,
      text: firstText.text.length > 0 ? `${stamp}\n${firstText.text}` : stamp,
    };
    return {
      ...message,
      content: nextContent,
    };
  });
}
