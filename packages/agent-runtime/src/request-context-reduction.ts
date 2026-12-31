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

type ToolTextCap = { source: string; cap: number };
type ToolTextCaps = Map<string, ToolTextCap>;

function textKey(message: Extract<AgentMessage, { role: "toolResult" }>, index: number): string {
  return JSON.stringify([message.toolCallId, index]);
}

/** Session-owned projection decisions; no transcript or persisted state changes. */
export class RequestContextReducer {
  private readonly caps: ToolTextCaps = new Map();

  reduce(messages: AgentMessage[], options: Options): RequestContextReduction {
    // Check exact source text as well as call identity: replay/extension edits
    // must never reuse an obsolete projection. Drop compacted/removed results.
    const present = new Set<string>();
    for (const message of messages) {
      if (message.role !== "toolResult") continue;
      message.content.forEach((block, index) => {
        if (block.type !== "text") return;
        const key = textKey(message, index);
        if (this.caps.get(key)?.source === block.text) present.add(key);
      });
    }
    for (const key of this.caps.keys()) {
      if (!present.has(key)) this.caps.delete(key);
    }
    return reduceContext(messages, options, this.caps);
  }
}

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
  return reduceContext(messages, options);
}

function reduceContext(
  messages: AgentMessage[],
  options: Options,
  stableCaps?: ToolTextCaps,
): RequestContextReduction {
  const originalTokens = estimateContextTokens(messages).tokens;
  const triggerTokens = Math.floor(
    options.hardLimit * REQUEST_REDUCTION_TRIGGER_RATIO,
  );
  const targetTokens = Math.floor(
    options.hardLimit * REQUEST_REDUCTION_TARGET_RATIO,
  );
  const pressureTokens = Math.max(options.pressureTokens, originalTokens);
  const pressured = pressureTokens >= triggerTokens;
  if ((pressureTokens < triggerTokens && !stableCaps?.size) || messages.length === 0) {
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
      const proposedCap = message.isError
        ? REQUEST_REDUCTION_ERROR_RESULT_CHARS
        : recentToolResults.has(index)
          ? REQUEST_REDUCTION_TOOL_RESULT_CHARS
          : REQUEST_REDUCTION_STALE_TOOL_RESULT_CHARS;
      const content = message.content.map((block, blockIndex) => {
        const key = textKey(message, blockIndex);
        const saved = stableCaps?.get(key);
        if (!pressured && !saved) return block;
        // Aging out of the recent set alone must not rewrite a sent prefix.
        const cap = block.type === "text" && saved?.source === block.text
          ? message.isError ? Math.min(saved.cap, proposedCap) : saved.cap
          : proposedCap;
        if (block.type !== "text" ||
            options.preserveToolResultText?.(message, block.text)) return block;
        stableCaps?.set(key, { source: block.text, cap });
        if (block.text.length <= cap) return block;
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
    reduced = reduced.map((message, messageIndex) => {
      if (message.role !== "toolResult") return message;
      const content = message.content.map((block, blockIndex) => {
        if (block.type !== "text" || block.text.length <= 240 ||
            options.preserveToolResultText?.(message, block.text)) return block;
        const source = messages[messageIndex];
        const original = source.role === "toolResult" ? source.content[blockIndex] : undefined;
        if (original?.type === "text") stableCaps?.set(textKey(message, blockIndex), { source: original.text, cap: 240 });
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
