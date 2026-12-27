import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { estimateContextTokens, estimateTokens } from "./pi-runtime-estimates.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";

/** Start trimming request-local history before the hard compaction boundary. */
export const REQUEST_REDUCTION_TRIGGER_RATIO = 0.65;
/** Aim below the trigger so one large tool result does not immediately return. */
export const REQUEST_REDUCTION_TARGET_RATIO = 0.52;
/** Keep the newest tool results readable; older results are historical evidence. */
export const REQUEST_REDUCTION_RECENT_TOOL_RESULTS = 3;
export const REQUEST_REDUCTION_TOOL_RESULT_CHARS = 1_200;
export const REQUEST_REDUCTION_STALE_TOOL_RESULT_CHARS = 500;
export const REQUEST_REDUCTION_ERROR_RESULT_CHARS = 300;
export const REQUEST_REDUCTION_SUMMARY_MARKER =
  "\n\n[older tool output shortened for this request]";

export type RequestContextReductionDiagnostics = {
  originalTokens: number;
  reducedTokens: number;
  toolResultsShortened: number;
  thinkingBlocksRemoved: number;
  applied: boolean;
};

export type RequestContextReduction = {
  messages: AgentMessage[];
  diagnostics: RequestContextReductionDiagnostics;
};

type Options = {
  /** Full durable-context tokens, including the latest provider usage when available. */
  pressureTokens: number;
  hardLimit: number;
  /** Only the issuing gate may exempt an exact receipt; tokens still count toward the budget. */
  preserveToolResultText?: (message: Extract<AgentMessage, { role: "toolResult" }>, text: string) => boolean;
};

/**
 * Estimate the durable window without letting a request-local reduction lower
 * it. pi's `estimateContextTokens` intentionally trusts the newest successful
 * assistant usage. That is correct for one outbound request, but a reduced
 * request can report a much smaller usage than the complete transcript that we
 * still retain. Taking the strongest usage base in this checkpoint generation
 * and adding the messages after it gives us a monotonic durable ledger. A
 * compaction naturally resets the ledger because `buildSessionContext` removes
 * the covered messages and starts with the new checkpoint summary.
 */
export function estimateDurableContextTokens(messages: AgentMessage[]): number {
  let trailingTokens = 0;
  let strongest = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role === "assistant" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error" &&
      message.usage
    ) {
      const usageTokens = calculateContextTokens(message.usage);
      if (usageTokens > 0) {
        strongest = Math.max(strongest, usageTokens + trailingTokens);
      }
    }
    trailingTokens += estimateTokens(message);
  }
  return Math.max(strongest, trailingTokens);
}

/**
 * Reduce only the copy sent to the next model request. The durable transcript
 * remains untouched, and every tool-result message keeps its call id so the
 * provider still sees a valid conversation shape.
 */
export function reduceRequestContext(
  messages: AgentMessage[],
  options: Options,
): RequestContextReduction {
  const originalTokens = estimateContextTokens(messages).tokens;
  const triggerTokens = Math.floor(
    options.hardLimit * REQUEST_REDUCTION_TRIGGER_RATIO,
  );
  const targetTokens = Math.floor(
    options.hardLimit * REQUEST_REDUCTION_TARGET_RATIO,
  );
  const pressureTokens = Math.max(options.pressureTokens, originalTokens);
  if (pressureTokens < triggerTokens || messages.length === 0) {
    return {
      messages,
      diagnostics: {
        originalTokens,
        reducedTokens: originalTokens,
        toolResultsShortened: 0,
        thinkingBlocksRemoved: 0,
        applied: false,
      },
    };
  }

  const toolResultIndexes = messages.flatMap((message, index) =>
    message.role === "toolResult" ? [index] : [],
  );
  const recentToolResults = new Set(
    toolResultIndexes.slice(-REQUEST_REDUCTION_RECENT_TOOL_RESULTS),
  );
  let toolResultsShortened = 0;
  let thinkingBlocksRemoved = 0;
  let reduced = messages.map((message, index) => {
    let next = message;
    if (message.role === "toolResult") {
      const cap = message.isError
        ? REQUEST_REDUCTION_ERROR_RESULT_CHARS
        : recentToolResults.has(index)
          ? REQUEST_REDUCTION_TOOL_RESULT_CHARS
          : REQUEST_REDUCTION_STALE_TOOL_RESULT_CHARS;
      const content = message.content.map((block) => {
        if (block.type !== "text" || block.text.length <= cap ||
            options.preserveToolResultText?.(message, block.text)) return block;
        toolResultsShortened += 1;
        return {
          ...block,
          text:
            block.text.slice(0, cap) + REQUEST_REDUCTION_SUMMARY_MARKER,
        };
      });
      if (content.some((block, blockIndex) => block !== message.content[blockIndex])) {
        next = { ...message, content };
      }
    }
    if (next.role === "assistant") {
      const content = next.content.filter((block) => {
        if (block.type !== "thinking") return true;
        thinkingBlocksRemoved += 1;
        return false;
      });
      if (content.length !== next.content.length) next = { ...next, content };
    }
    return next;
  });

  let reducedTokens = estimateRequestTokens(reduced);
  if (reducedTokens > targetTokens) {
    // A second bounded pass is reserved for genuinely pressured requests. It
    // keeps the conversation shape intact while removing the remaining bulk.
    reduced = reduced.map((message) => {
      if (message.role !== "toolResult") return message;
      const content = message.content.map((block) => {
        if (block.type !== "text" || block.text.length <= 240 ||
            options.preserveToolResultText?.(message, block.text)) return block;
        toolResultsShortened += 1;
        return {
          ...block,
          text: block.text.slice(0, 240) + REQUEST_REDUCTION_SUMMARY_MARKER,
        };
      });
      return content.some((block, blockIndex) => block !== message.content[blockIndex])
        ? { ...message, content }
        : message;
    });
    reducedTokens = estimateRequestTokens(reduced);
  }

  return {
    messages: reduced,
    diagnostics: {
      originalTokens,
      reducedTokens,
      toolResultsShortened,
      thinkingBlocksRemoved,
      applied: toolResultsShortened > 0 || thinkingBlocksRemoved > 0,
    },
  };
}

function estimateRequestTokens(messages: AgentMessage[]): number {
  return messages.reduce((total, message) => total + estimateTokens(message), 0);
}
