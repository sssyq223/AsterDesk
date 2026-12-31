import { estimateTokens } from "./pi-runtime-estimates.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type Entry, type CompactionEntry, type CompactionPreparation, type CompactionSettings } from "./pi-runtime-types.js";
import { isRecord } from "./agent-messages.js";
import { replayRetainedUserMessages, selectRecentTail, selectRetainedUserMessages } from "./compaction-tail.js";
import { retainedUserMessageBudget, type ContextBudget } from "./context-compaction-policy.js";
const COMPACTION_RETAINED_USER_TOKENS = 10_000;
export type CompactionRetentionMode = "active_turn" | "completed_turn";

/**
 * A pi preparation plus the anchor the checkpoint is filed against.
 *
 * pi 0.84 dropped `firstKeptEntryId` from `CompactionPreparation`: the
 * compaction entry it writes *is* the boundary, so nothing needs to name the
 * first kept entry. We still record ours — it becomes
 * `ContextCompactionRecord.firstKeptMessageId`, which is persisted and reported
 * on `compaction_end` — so the Codex-shaped reshape below carries it alongside
 * pi's fields.
 */
export type ShapedPreparation = CompactionPreparation & {
  /** Replayed user anchors are evidence for the model, not fresh requests. */
  inheritedPromptCount?: number;
  firstKeptEntryId?: string;
  /** Literal historical user prompts kept beside the rolling summary. */
  retainedUserMessages?: AgentMessage[];
};

export const COMPACTION_FALLBACK_MARKER =
  "[automatic context recovery: older context was omitted after summary generation failed]";
/** Stored in place of a carried-forward summary when a fallback had none. */
const COMPACTION_FALLBACK_NO_SUMMARY =
  "No previous context checkpoint is available.";

/**
 * A retained-tail fallback stores any carried-forward summary ahead of the
 * recovery notice, separated by `COMPACTION_FALLBACK_MARKER` (see
 * `createFallbackCheckpoint`). Only the notice is synthetic: the text before
 * the marker is the real summary the failed compaction was carrying forward.
 * Strip the notice — and the "no previous summary" placeholder — so the next
 * summarization rebuilds from that real summary instead of updating a notice
 * that never was a summary (#224), without discarding the history it carried.
 */
function stripCompactionFallbackNotice(
  summary: string | undefined,
): string | undefined {
  if (!summary) return undefined;
  const markerIndex = summary.indexOf(COMPACTION_FALLBACK_MARKER);
  if (markerIndex === -1) return summary;
  const carried = summary.slice(0, markerIndex).trim();
  if (carried.length === 0 || carried === COMPACTION_FALLBACK_NO_SUMMARY) {
    return undefined;
  }
  return carried;
}

/**
 * Carry the literal user anchors from one checkpoint into the next. They are
 * deliberately preferred before newly selected prompts: otherwise a later
 * compaction could evict the original reference-project names even though the
 * previous checkpoint had preserved them successfully.
 */
function mergeRetainedUserMessages(
  inherited: AgentMessage[],
  fresh: AgentMessage[],
  maxTokens: number,
): AgentMessage[] {
  const budget = Math.max(0, Math.floor(maxTokens));
  if (budget === 0) return [];
  const result: AgentMessage[] = [];
  const seen = new Set<string>();
  let tokens = 0;
  for (const message of [...inherited, ...fresh]) {
    let identity: string;
    try {
      identity = JSON.stringify(message);
    } catch {
      identity = `${message.role}:${message.timestamp}`;
    }
    if (seen.has(identity)) continue;
    seen.add(identity);
    const cost = Math.max(1, Math.ceil(estimateTokens(message)));
    if (cost > budget - tokens) continue;
    result.push(message);
    tokens += cost;
    if (tokens >= budget) break;
  }
  return result;
}

export function prepareContextCompactionInput(
  enabled: boolean,
  entries: Entry[],
  budget: ContextBudget,
  retainedUserTokens = retainedUserMessageBudget(budget),
  retentionMode: CompactionRetentionMode = "completed_turn",
  boundaryEntryId?: string,
): { ok: true; value: ShapedPreparation | undefined } | Extract<ReturnType<typeof prepareCompaction>, { ok: false }> {
  const prepared = prepareCompaction(entries, {
    enabled: enabled,
    reserveTokens: budget.requestHeadroom,
    keepRecentTokens: retainedUserTokens,
  } satisfies CompactionSettings);
  if (!prepared.ok || !prepared.value) return prepared;
  // pi picks `previousSummary` straight from the previous compaction entry.
  // A retained-tail fallback stores its carried-forward summary ahead of a
  // recovery notice; feeding the notice to the next run makes the model
  // *update* a summary that never existed and cements the failure. Strip the
  // notice while keeping the carried-forward summary, so the next
  // summarization request still sees the history it was carrying (#224).
  const previousSummary = stripCompactionFallbackNotice(
    prepared.value.previousSummary,
  );
  const previousCompaction = [...entries]
    .reverse()
    .find((entry): entry is CompactionEntry => entry.type === "compaction");
  const inheritedRetainedUserMessages = previousCompaction
    ? replayRetainedUserMessages(
        isRecord(previousCompaction.details)
          ? previousCompaction.details.retainedUserMessages
          : undefined,
      ) ?? []
    : [];
  return {
    ok: true as const,
    value: piWindowPreparation(
      {
        ...prepared.value,
        ...(previousSummary === prepared.value.previousSummary
          ? {}
          : { previousSummary: previousSummary }),
      },
      retainedUserTokens,
      retentionMode,
      boundaryEntryId,
      inheritedRetainedUserMessages,
    ),
  };
}

export function piWindowPreparation(
  preparation: CompactionPreparation,
  retainedWindowTokens: number,
  retentionMode: CompactionRetentionMode,
  boundaryEntryId?: string,
  inheritedRetainedUserMessages: AgentMessage[] = [],
): ShapedPreparation {
  // PI keeps turns atomic and may therefore put one very large parallel tool
  // batch wholly in `retainedTail`. Re-cut the complete ordered range under
  // AsterDesk's model-derived budget, then summarize every original message
  // before that cut. This combines PI's coherent window with PI-Desktop's
  // hard-budget protection instead of letting an atomic batch bypass it.
  const originalRange = [
    ...preparation.messagesToSummarize,
    ...preparation.turnPrefixMessages,
    ...preparation.retainedTail,
  ];
  const baseTail = selectRecentTail(originalRange, retainedWindowTokens);
  const firstOriginalTailIndex = baseTail.reduce((first, message) => {
    const index = originalRange.indexOf(message);
    return index >= 0 ? Math.min(first, index) : first;
  }, originalRange.length);
  const retainedTail =
    retentionMode === "active_turn" &&
    !baseTail.some((message) => message.role === "user")
      ? selectRecentTail(originalRange, retainedWindowTokens, {
          latestUserGoal: true,
        })
      : baseTail;
  // Details-only anchors are not part of pi's virtual retained tail, so put
  // them back into the next summary request as literal user messages. This
  // makes preservation cumulative across repeated compactions, even if an
  // earlier model summary generalized the project names. They stay out of
  // the contiguous retained tail so tool-call/result pairing is unchanged.
  // Codex keeps a bounded copy of recent historical user requests in the
  // compacted history. Preserve the literal prompts that preceded the
  // contiguous tail so project names, URLs, and explicit acceptance
  // criteria remain available even when the model summary generalizes them.
  const freshRetainedUserMessages = selectRetainedUserMessages(
    originalRange,
    Math.min(
      COMPACTION_RETAINED_USER_TOKENS,
      Math.max(0, Math.floor(retainedWindowTokens * 0.75)),
    ),
    firstOriginalTailIndex,
  );
  const retainedUserMessages = mergeRetainedUserMessages(
    inheritedRetainedUserMessages,
    freshRetainedUserMessages,
    Math.min(
      COMPACTION_RETAINED_USER_TOKENS,
      Math.max(0, Math.floor(retainedWindowTokens * 0.75)),
    ),
  );
  return {
    ...preparation,
    firstKeptEntryId: boundaryEntryId,
    ...(inheritedRetainedUserMessages.length ? { inheritedPromptCount: inheritedRetainedUserMessages.length } : {}),
    messagesToSummarize: [
      ...inheritedRetainedUserMessages,
      ...originalRange.slice(0, firstOriginalTailIndex),
    ],
    turnPrefixMessages: [],
    isSplitTurn: false,
    retainedTail,
    ...(retainedUserMessages.length > 0 ? { retainedUserMessages } : {}),
  };
}
