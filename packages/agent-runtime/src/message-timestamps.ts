/** Ignore synthetic test timestamps (< 2000-01-01T00:00:00Z) and non-finite values. */
const MIN_VALID_TIMESTAMP_MS = 946_684_800_000;
const LEADING_STAMP_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\](?:\s|$)/;

function recordedDate(timestamp: number): Date | undefined {
  if (!Number.isFinite(timestamp) || timestamp < MIN_VALID_TIMESTAMP_MS) return undefined;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Never substitute the restore clock or current device zone for a missing source. */
export function restoredAssistantTimestamp(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value);
  if (!match) return 0;
  // Date.parse normalizes calendar overflows such as February 30.
  const [, year, month, day] = match;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.toISOString().slice(0, 10) !== value.slice(0, 10)) return 0;
  return recordedDate(Date.parse(value))?.getTime() ?? 0;
}

/** Stable across device zone changes. The sender's calendar zone is unknown. */
export function formatAssistantMessageTimestamp(timestamp: number): string {
  const date = recordedDate(timestamp);
  return date ? `[Recorded at ${date.toISOString()}]` : "[Recorded time unknown]";
}

/** Format a Unix ms timestamp in host local time as `[YYYY-MM-DD HH:mm]`. */
export function formatMessageTimestamp(timestamp: number): string | undefined {
  const date = recordedDate(timestamp);
  if (!date) return undefined;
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
  return projectUserTimestamps(messages, (value) => typeof value === "number" ? format(value) : undefined, LEADING_STAMP_RE);
}

/**
 * Project raw turns once, before convertToLlm. The first marker is always
 * runtime-authored, even when the user supplied an identical first line.
 */
export function stampAssistantUserMessagesForLlm<T extends { role: string }>(messages: T[]): T[] {
  return projectUserTimestamps(messages, (value) =>
    formatAssistantMessageTimestamp(typeof value === "number" ? value : NaN));
}

function projectUserTimestamps<T extends { role: string }>(
  messages: T[],
  format: (timestamp: unknown) => string | undefined,
  existingPrefix?: RegExp,
): T[] {
  return messages.map((message) => {
    if (message.role !== "user") return message;
    const userMessage = message as T & { timestamp?: unknown; content?: unknown };
    const stamp = format(userMessage.timestamp);
    if (!stamp) return message;
    const { content } = userMessage;
    if (typeof content === "string") {
      if (existingPrefix?.test(content)) return message;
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
    if (existingPrefix?.test(firstText.text)) return message;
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
