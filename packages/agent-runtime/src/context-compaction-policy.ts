import { estimateContextTokens } from "./pi-runtime-estimates.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionSettings } from "@asterdesk/shared";
import { DEFAULT_CONTEXT_WINDOW } from "./provider-binding.js";
import { estimateDurableContextTokens } from "./request-context-reduction.js";

/**
 * Minimum tokens held back from the context window for system/tool prompt
 * overhead on small windows. Larger windows follow Codex's 90% auto-compact
 * limit; the floor keeps our estimate-only guard safe when the fixed prompt is
 * a material share of a 32K or smaller window.
 */
const COMPACTION_RESERVE_FLOOR_TOKENS = 16_384;
/** Codex's default `auto_compact_token_limit`: 90% of the model window. */
const COMPACTION_AUTO_LIMIT_RATIO = 0.9;
/**
 * Retained-tail target as a share of the safe budget, bounded so a 32K window
 * still keeps a usable tail and a 1M window does not carry the whole session
 * forward. A single fixed token count cannot serve both.
 */
const COMPACTION_KEEP_RECENT_RATIO = 0.1;
const COMPACTION_MIN_KEEP_RECENT_TOKENS = 4_000;
const COMPACTION_MAX_KEEP_RECENT_TOKENS = 32_000;

/**
 * Automatic protection is on unless a caller explicitly disables it. The token
 * thresholds carried by the legacy settings shape are ignored: they are derived
 * from the active model's context window in `contextBudget`, because no single
 * configured number fits both a 32K and a 1M window.
 */
export function compactionEnabled(value?: Partial<ContextCompactionSettings>): boolean {
  return value?.enabled !== false;
}

/**
 * The two compaction families Codex has. `summary` spends a model request on a
 * structured summary of the boundary range; `fresh_window` rolls the context
 * over without summarizing it, the way Codex's token-budget compaction calls
 * `start_new_context_window()`.
 *
 * This is not a user-facing setting — Codex does not expose it either, and a
 * user cannot judge the trade-off from the UI. It exists so the no-summary
 * family is implemented and reachable, not configurable.
 */
export type CompactionStrategy = "summary" | "fresh_window";

export function resolveCompactionStrategy(
  option?: CompactionStrategy,
): CompactionStrategy {
  if (option) return option;
  return process.env.ASTERDESK_COMPACTION_STRATEGY === "fresh_window"
    ? "fresh_window"
    : "summary";
}

export const CONTEXT_COMPACTION_TOOL_NAME = "new_context";
export const CONTEXT_COMPACTION_TOOL_DESCRIPTION =
  "Start a new context window. Does not clear, reset, or otherwise affect environment state.";
/** Codex's `NEW_CONTEXT_WINDOW_MESSAGE`, one per family. */
export const CONTEXT_COMPACTION_TOOL_REPLY: Record<CompactionStrategy, string> = {
  fresh_window:
    "A new context window will start without summarizing conversation history.",
  summary:
    "A new context window will start with a summary of the conversation history.",
};

/**
 * Two-tier budget reminder, matching Codex's `TokenBudgetReminder` and
 * `AutoCompactFallbackPrompt`. Codex reads both thresholds and both texts from
 * per-model metadata; we have no such feed, so the thresholds are derived from
 * the same hard limit the compaction guard uses and the texts are ours.
 */
export const CONTEXT_REMINDER_MIN_TOKENS = 8_000;
export const CONTEXT_REMINDER_MAX_TOKENS = 32_000;
export const CONTEXT_REMINDER_RATIO = 0.15;
/** Close enough to the boundary that the next turn is likely to cross it. */
export const CONTEXT_FALLBACK_REMINDER_TOKENS = 2_000;
/** Preserve the early safety margin on small windows with a large reserve floor. */
export function backgroundCompactionLimit({ hardLimit, requestHeadroom, compactionWindow }: ContextBudget): number {
  const window = compactionWindow ?? (hardLimit + requestHeadroom);
  return Math.floor(Math.min(window * 0.8, hardLimit * 0.95));
}
/** A failed background summary already used the provider's bounded retries. */
export const BACKGROUND_COMPACTION_RETRY_BASE_MS = 5_000;
export const BACKGROUND_COMPACTION_MAX_RETRIES = 3;

export function contextBudgetReminder(remaining: number): string {
  return [
    "<context_budget>",
    `About ${remaining.toLocaleString("en-US")} tokens of working context remain before this conversation is compacted.`,
    "Start closing out: write anything durable to files, and prefer targeted reads over broad exploration.",
    `You may call ${CONTEXT_COMPACTION_TOOL_NAME} to start the new window yourself once the current step is at a clean stopping point.`,
    "</context_budget>",
  ].join("\n");
}

export function contextFallbackReminder(): string {
  return [
    "<context_budget>",
    "The working context is at its limit: the next request compacts this conversation automatically.",
    "Write down now, in this turn, whatever must survive — file paths, decisions, and the exact next step — because unsummarized detail will not be available afterwards.",
    "</context_budget>",
  ].join("\n");
}

/**
 * Context thresholds derived from the active model's window.
 *
 * Durable usage at the hard limit waits for a checkpoint before continuation.
 * Pending background preparation never authorizes request-local trimming.
 */
export type ContextBudget = {
  /** Optional working window for scheduling summaries independently of provider capacity. */
  compactionWindow?: number;
  /** Estimated tokens in the reconstructed model context. */
  tokens: number;
  /** Point where an uncompacted provider request is no longer allowed. */
  hardLimit: number;
  /** Tokens reserved for the request's own prompt and output. */
  requestHeadroom: number;
  /** Approximate recent-context tokens a checkpoint should retain. */
  keepRecentTokens: number;
};

/** Include the actual live system/tool journal before the final request guard. */
export function budgetWithRequest(budget: ContextBudget, messages: AgentMessage[]): ContextBudget {
  return { ...budget, tokens: Math.max(budget.tokens, estimateContextTokens(messages).tokens) };
}

function automaticLimit(window: number): number {
  const reserve = Math.min(COMPACTION_RESERVE_FLOOR_TOKENS, Math.max(1, Math.floor(window * 0.5)));
  return Math.max(1, Math.min(Math.floor(window * COMPACTION_AUTO_LIMIT_RATIO), window - reserve));
}

/** Summary input may use provider capacity, but the output should stay compact. */
export function summaryBudget(budget: ContextBudget): ContextBudget {
  if (budget.compactionWindow === undefined) return budget;
  const requestHeadroom = budget.compactionWindow - automaticLimit(budget.compactionWindow);
  return { ...budget, hardLimit: budget.hardLimit + budget.requestHeadroom - requestHeadroom, requestHeadroom };
}

export function contextBudget(
  model: { contextWindow: number; compactionWindow?: number; maxTokens?: number },
  messages: AgentMessage[],
  scope: "durable" | "request" = "durable",
): ContextBudget {
  const contextWindow = Math.max(
    1,
    Math.round(model.contextWindow || DEFAULT_CONTEXT_WINDOW),
  );
  const compactionWindow = model.compactionWindow;
  const retentionLimit = automaticLimit(compactionWindow ?? contextWindow);
  // A separate capacity protects the entire request, including its output.
  // The smaller working window still governs scheduling and summary size.
  const hardLimit = compactionWindow === undefined ? retentionLimit
    : Math.max(1, contextWindow - Math.max(COMPACTION_RESERVE_FLOOR_TOKENS, model.maxTokens ?? 0));
  const requestHeadroom = Math.max(0, contextWindow - hardLimit);
  const keepRecentTokens = Math.min(
    Math.max(
      COMPACTION_MIN_KEEP_RECENT_TOKENS,
      Math.min(
        COMPACTION_MAX_KEEP_RECENT_TOKENS,
        Math.floor(retentionLimit * COMPACTION_KEEP_RECENT_RATIO),
      ),
    ),
    Math.max(1, Math.floor(retentionLimit * 0.5)),
  );
  return {
    tokens:
      scope === "durable"
        ? estimateDurableContextTokens(messages)
        : estimateContextTokens(messages).tokens,
    hardLimit,
    ...(compactionWindow === undefined ? {} : { compactionWindow }),
    requestHeadroom,
    keepRecentTokens,
  };
}

export function retainedUserMessageBudget(budget: ContextBudget): number {
  return Math.max(
    1,
    Math.min(
      budget.keepRecentTokens,
      Math.floor(budget.hardLimit * 0.5),
    ),
  );
}
