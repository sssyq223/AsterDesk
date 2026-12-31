import type { UiMessage } from "@asterdesk/shared";
import { calculateCacheRate } from "./context-usage";

/**
 * Token-weighted parent request usage since the latest non-steering prompt.
 * Unlike visual processing blocks, this scope survives a context checkpoint.
 * A paged tail cannot establish the beginning of a turn, so it stays unknown.
 */
export function calculateTurnCacheRate(messages: readonly UiMessage[]): number | undefined {
  const start = messages.findLastIndex(message =>
    message.role === "user" && !message.parentToolCallId && !message.steering,
  );
  if (start < 0) return undefined;

  let input = 0;
  let read = 0;
  let write = 0;
  for (let index = start + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant" || message.parentToolCallId) continue;
    const usage = message.usage;
    if (!usage) {
      // An unfinished response has not reported usage yet. A settled response
      // without accounting cannot silently disappear from a complete total.
      if (message.status !== "streaming") return undefined;
      continue;
    }
    const cacheRead = usage.cacheReadTokens;
    const cacheWrite = usage.cacheWriteTokens ?? 0;
    if (cacheRead === undefined) return undefined;
    if (calculateCacheRate(usage.inputTokens, cacheRead, cacheWrite) === undefined) {
      // A truly empty record contributes nothing, but unknown/invalid cache
      // accounting must not masquerade as zero uncached input.
      if (usage.inputTokens === 0 && usage.cacheReadTokens === 0 && cacheWrite === 0) continue;
      return undefined;
    }
    input += usage.inputTokens;
    read += cacheRead;
    write += cacheWrite;
  }
  return calculateCacheRate(input, read, write);
}
