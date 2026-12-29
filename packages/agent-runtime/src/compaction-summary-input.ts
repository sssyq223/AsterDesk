import { convertToLlm, serializeConversation } from "./pi-runtime-messages.js";
import { estimateTokens } from "./pi-runtime-estimates.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type CompactionPreparation } from "./pi-runtime-types.js";
import type { RetryPolicy, Usage } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_TOKENS } from "./provider-binding.js";
import { estimatePromptTextTokens } from "./compaction-token-estimate.js";

export { estimatePromptTextTokens } from "./compaction-token-estimate.js";

/**
 * Sizing and retry policy for the automatic summary request (ADR 0282).
 *
 * The runtime serializes the messages it summarizes into one text prompt and
 * caps every tool result at 2 000 characters while doing so. The runtime's
 * budget guard used to add up `estimateTokens` over the raw messages instead,
 * so a session whose bulk was tool output looked several times larger than the
 * prompt it would actually send and was routed to retained-tail recovery
 * without ever asking the model (issue #543). These helpers now size and split
 * the complete serialized input; the runtime never rewrites messages to make
 * a failed summary fit.
 */

/**
 * One compaction summary is best-effort, but a 20-second deadline was too short
 * for a large summary request:
 * real sessions repeatedly fell back even while ordinary model calls remained
 * healthy. Background generation does not block the active response, so allow
 * each attempt two minutes and retain the bounded transient retry policy.
 */
export const COMPACTION_SUMMARY_REQUEST_TIMEOUT_MS = 120_000;
/**
 * Retries after the first failed summary request. pi-ai only retries responses
 * its classifier calls transient (overload, 5xx, dropped streams, timeouts);
 * quota, auth, and malformed-request failures return on the first attempt.
 * Waits are 2s and 4s, so fast transient failures add at most ~6s of wall
 * clock before the failure is surfaced for an explicit retry.
 */
export const COMPACTION_SUMMARY_MAX_RETRIES = 2;
export const COMPACTION_SUMMARY_RETRY_BASE_MS = 2_000;

export const COMPACTION_SUMMARY_RETRY_POLICY: RetryPolicy = {
  enabled: true,
  maxRetries: COMPACTION_SUMMARY_MAX_RETRIES,
  baseDelayMs: COMPACTION_SUMMARY_RETRY_BASE_MS,
};

/**
 * Only explicit legacy reductions shorten tool output to this limit.
 * Automatic text summaries omit thinking at serialization time.
 */
export const COMPACTION_REDUCED_TOOL_RESULT_CHARS = 500;

const REDUCED_TOOL_RESULT_SUFFIX = "\n\n[... tool output truncated for the summary request]";

/** Room for the summary prompt template beyond the model output allowance. */
export const COMPACTION_SUMMARY_PROMPT_SAFETY_TOKENS = 2_048;
/** Prevent one checkpoint from turning into an unbounded number of requests. */
export const COMPACTION_SUMMARY_MAX_CHUNKS = 16;
/** Estimation margin for per-message serialization overhead. */
export const COMPACTION_SUMMARY_CHUNK_MARGIN = 0.9;
export const SUMMARY_CHUNK_TRUNCATION_MARKER =
  "\n\n[message truncated: the summary request budget could not carry it whole]";

export type CompactionSummaryInput = Pick<
  CompactionPreparation,
  "messagesToSummarize" | "turnPrefixMessages" | "isSplitTurn" | "previousSummary"
>;

/**
 * Tokens the summary request(s) will carry for this input, using pi's own
 * serialization and the cached-summary path's conservative non-ASCII estimate.
 * A split turn issues two requests (history, then turn prefix);
 * the larger one is the one that has to fit.
 */
export function estimateSummaryPromptTokens(input: CompactionSummaryInput): number {
  const history =
    serializeConversation(convertToLlm(input.messagesToSummarize)) +
    (input.previousSummary ?? "");
  const turnPrefix =
    input.isSplitTurn && input.turnPrefixMessages.length > 0
      ? serializeConversation(convertToLlm(input.turnPrefixMessages))
      : "";
  return Math.max(estimatePromptTextTokens(history), estimatePromptTextTokens(turnPrefix));
}

/**
 * Compatibility helper for callers that explicitly request a reduced copy.
 * The automatic runtime deliberately does not call this function because a
 * summary retry must preserve every durable message byte-for-byte.
 */
export function reduceSummaryInput<T extends CompactionSummaryInput>(
  input: T,
): T | undefined {
  let changed = false;
  const reduce = (messages: AgentMessage[]) =>
    messages.map((message) => {
      const reduced = reduceMessage(message);
      if (reduced !== message) changed = true;
      return reduced;
    });
  const messagesToSummarize = reduce(input.messagesToSummarize);
  const turnPrefixMessages = reduce(input.turnPrefixMessages);
  if (!changed) return undefined;
  return { ...input, messagesToSummarize, turnPrefixMessages };
}

function reduceMessage(message: AgentMessage): AgentMessage {
  if (message.role === "toolResult") {
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type !== "text") return block;
      const text = boundToolResultText(block.text);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    return changed ? { ...message, content } : message;
  }
  return withoutThinking(message);
}

function withoutThinking(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant" || !message.content.some(block => block.type === "thinking")) {
    return message;
  }
  return { ...message, content: message.content.filter(block => block.type !== "thinking") };
}

function boundToolResultText(text: string): string {
  if (text.length <= COMPACTION_REDUCED_TOOL_RESULT_CHARS) return text;
  return text.slice(0, COMPACTION_REDUCED_TOOL_RESULT_CHARS) + REDUCED_TOOL_RESULT_SUFFIX;
}

/** Output allowance used by pi for one summary request. */
export function compactionSummaryOutputBudget(input: {
  requestHeadroom: number;
  modelMaxTokens?: number;
}): number {
  return Math.min(
    Math.floor(input.requestHeadroom * 0.8),
    Math.max(1, Math.round(input.modelMaxTokens || DEFAULT_MAX_TOKENS)),
  );
}

/** Maximum serialized input tokens one summary request may carry. */
export function compactionSummaryInputLimit(input: {
  hardLimit: number;
  requestHeadroom: number;
  modelMaxTokens?: number;
}): number {
  return Math.max(
    1,
    input.hardLimit +
      input.requestHeadroom -
      compactionSummaryOutputBudget(input) -
      COMPACTION_SUMMARY_PROMPT_SAFETY_TOKENS,
  );
}

function summaryChunkCost(message: AgentMessage): number {
  const visible = withoutThinking(message);
  if (visible.role === "assistant" && visible.content.length === 0) return 0;
  // Keep the raw floor for images and oversized tool results, but never
  // charge the rolling summary for thinking absent from its text prompt.
  return Math.max(
    1,
    estimateTokens(visible),
    estimatePromptTextTokens(serializeConversation(convertToLlm([visible])) + "\n\n"),
  );
}

/** Room for the previous summary and later chunks' model-generated summaries. */
export function compactionSummaryReserveTokens(input: {
  previousSummary?: string;
  outputBudget: number;
}): number {
  return Math.max(0, estimatePromptTextTokens(input.previousSummary ?? ""), input.outputBudget);
}

/**
 * Split a summary range into contiguous, bounded requests. Each later request
 * receives the rolling summary produced by the previous chunk.
 */
export function planSummaryChunks(
  input: CompactionSummaryInput,
  options: { summaryInputLimit: number; reserveTokens: number },
): AgentMessage[][] | undefined {
  const range = [
    ...input.messagesToSummarize,
    ...(input.isSplitTurn ? input.turnPrefixMessages : []),
  ];
  if (range.length === 0) return undefined;
  // Also protect callers that estimated the carried summary with chars/4.
  const reserveTokens = compactionSummaryReserveTokens({
    previousSummary: input.previousSummary,
    outputBudget: options.reserveTokens,
  });
  const budget = Math.max(
    1,
    Math.floor(
      (options.summaryInputLimit - reserveTokens) *
        COMPACTION_SUMMARY_CHUNK_MARGIN,
    ),
  );
  const chunks: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  let tokens = 0;
  for (const message of range) {
    const cost = summaryChunkCost(message);
    if (current.length > 0 && tokens + cost > budget) {
      chunks.push(current);
      if (chunks.length >= COMPACTION_SUMMARY_MAX_CHUNKS) return undefined;
      current = [];
      tokens = 0;
    }
    // Never cut a user/tool message merely to make compaction fit. The caller
    // will retry the summary request or surface a compaction failure, leaving
    // the durable transcript untouched instead of installing a lossy window.
    if (cost > budget) return undefined;
    current.push(message);
    tokens += Math.min(cost, budget);
  }
  if (current.length > 0) chunks.push(current);
  return chunks.length > 0 ? chunks : undefined;
}

/** Aggregate provider usage across a chain of chunked summary requests. */
export function addSummaryUsage(
  total: Usage | undefined,
  next: Usage | undefined,
): Usage | undefined {
  if (!next) return total;
  if (!total) return next;
  const cacheWrite1h = total.cacheWrite1h ?? next.cacheWrite1h;
  const reasoning = total.reasoning ?? next.reasoning;
  return {
    input: total.input + next.input,
    output: total.output + next.output,
    cacheRead: total.cacheRead + next.cacheRead,
    cacheWrite: total.cacheWrite + next.cacheWrite,
    ...(cacheWrite1h === undefined
      ? {}
      : { cacheWrite1h: (total.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0) }),
    ...(reasoning === undefined
      ? {}
      : { reasoning: (total.reasoning ?? 0) + (next.reasoning ?? 0) }),
    totalTokens: total.totalTokens + next.totalTokens,
    cost: {
      input: (total.cost?.input ?? 0) + (next.cost?.input ?? 0),
      output: (total.cost?.output ?? 0) + (next.cost?.output ?? 0),
      cacheRead: (total.cost?.cacheRead ?? 0) + (next.cost?.cacheRead ?? 0),
      cacheWrite: (total.cost?.cacheWrite ?? 0) + (next.cost?.cacheWrite ?? 0),
      total: (total.cost?.total ?? 0) + (next.cost?.total ?? 0),
    },
  };
}
