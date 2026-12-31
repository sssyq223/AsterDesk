import { randomUUID } from "node:crypto";
import { preserveCheckpointEvidence } from "./checkpoint-evidence.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type Entry } from "./pi-runtime-types.js";
import type { Context, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import type { ContextCompactionRecord, SubagentThinkingLevel } from "@asterdesk/shared";
import { cloneSnapshot } from "./clone-snapshot.js";
import { isRecord, nowIso } from "./agent-messages.js";
import { checkpointDetailsWithGeneration } from "./compaction-checkpoint.js";
import { contextBudget, retainedUserMessageBudget, type ContextBudget, type CompactionStrategy } from "./context-compaction-policy.js";
import { prepareContextCompactionInput, type CompactionRetentionMode, type ShapedPreparation } from "./context-compaction-preparation.js";
import { compactionSummaryInstructions, fitSummaryInputToBudget, planSummaryRequests, generateCompactionText, generateChunkedCompaction, type CompactionBinding } from "./context-compaction-summary.js";
import { COMPACTION_RETAINED_TAIL_SHAPE } from "./compaction-tail.js";
import { SummaryOutputLimitError, CachedSummaryFallback, generateCachedCompaction, planCachedSummary, type CompactionRequestSnapshot } from "./compaction-cache.js";
import { addSummaryUsage } from "./compaction-summary-input.js";
import { compactionRequestOptions } from "./compaction-request.js";
import { omitThinkingModel } from "./thinking-level.js";
import { alignRetainedReasoningIdentity, harvestRetainedReasoning, type ReasoningReplayIdentity } from "./reasoning-replay.js";
import { buildSessionContext, normalizeToolCallPairs } from "./session-context.js";
import { formatAssistantMessageTimestamp, stampAssistantUserMessagesForLlm, stampUserMessagesForLlm } from "./message-timestamps.js";
import { stripCompactionMemoryEnvelope } from "./memory-compaction.js";
import { generateAssistantProfile, type AssistantProfileResult } from "./assistant-profile-extraction.js";

export type CheckpointBuildSuccess = {
  ok: true;
  checkpoint: ContextCompactionRecord;
  entries: Entry[];
  budget: ContextBudget;
  preparation: ShapedPreparation;
};

export type CheckpointBuildFailure = {
  ok: false;
  entries: Entry[];
  budget: ContextBudget;
  preparation?: ShapedPreparation;
  message: string;
  tokensBefore?: number;
  /**
   * False when the failure must be reported as-is instead of falling back to a
   * retained-tail checkpoint: the build was cancelled, or the transcript has no
   * durable boundary to anchor any checkpoint to.
   */
  recoverable: boolean;
  outputLimited?: boolean;
};

export type CheckpointBuild = CheckpointBuildSuccess | CheckpointBuildFailure;

export type ContextCheckpointInput = {
  entries: Entry[];
  budget?: ContextBudget;
  throughMessageId?: string;
  previousCheckpoint?: ContextCompactionRecord;
  request?: CompactionRequestSnapshot;
  binding: CompactionBinding;
  enabled: boolean;
  strategy: CompactionStrategy;
  thinkingLevel?: SubagentThinkingLevel;
  /** Actor-owned metadata, captured once, never a callback into live state. */
  details?: Record<string, unknown>;
  requestOptions?: (context: Context, options: SimpleStreamOptions, model: CompactionBinding["model"]) => SimpleStreamOptions;
  generateText?: typeof generateCompactionText;
};

/** Keep the Models collection/ports by identity, but snapshot all mutable data. */
function snapshotCheckpointInput(input: ContextCheckpointInput): ContextCheckpointInput {
  const { resolveAuth, ...providerData } = input.binding.provider;
  return {
    ...input,
    entries: cloneSnapshot(input.entries),
    budget: input.budget && { ...input.budget },
    previousCheckpoint: input.previousCheckpoint && cloneSnapshot(input.previousCheckpoint),
    request: input.request && cloneSnapshot(input.request),
    details: input.details && cloneSnapshot(input.details),
    binding: {
      ...input.binding,
      model: cloneSnapshot(input.binding.model),
      provider: { ...cloneSnapshot(providerData), ...(resolveAuth ? { resolveAuth } : {}) },
    },
  };
}

export function checkpointDetails(preparation: ShapedPreparation) {
  return {
    readFiles: [...preparation.fileOps.read].sort(),
    modifiedFiles: [
      ...new Set([
        ...preparation.fileOps.written,
        ...preparation.fileOps.edited,
      ]),
    ].sort(),
    ...(preparation.retainedUserMessages?.length
      ? { retainedUserMessages: preparation.retainedUserMessages }
      : {}),
  };
}

export function createContextCheckpoint(
  snapshot: Pick<ContextCheckpointInput, "previousCheckpoint" | "binding" | "details">,
  preparation: ShapedPreparation,
  throughMessageId: string,
  summary: string,
  usage?: Usage,
  details?: unknown,
): ContextCompactionRecord {
  return {
    id: randomUUID(),
    summary,
    firstKeptMessageId: preparation.firstKeptEntryId,
    throughMessageId,
    tokensBefore: Math.ceil(preparation.tokensBefore),
    ...(usage ? { usage } : {}),
    retainedTail: preparation.retainedTail,
    details: {
      ...checkpointDetailsWithGeneration(details, snapshot.previousCheckpoint),
      ...snapshot.details,
    },
    providerId: snapshot.binding.provider.id,
    modelId: snapshot.binding.provider.modelId,
    createdAt: nowIso(),
  };
}

export function retainedReasoningForCheckpoint(
  model: CompactionBinding["model"],preparation: ShapedPreparation): {
  retainedReasoning?: ReturnType<typeof harvestRetainedReasoning>;
} {
  const compat = model.compat as
    | { requiresReasoningContentOnAssistantMessages?: boolean }
    | undefined;
  if (!compat?.requiresReasoningContentOnAssistantMessages) return {};
  const retainedReasoning = harvestRetainedReasoning(
    preparation.messagesToSummarize,
  );
  return retainedReasoning.length > 0 ? { retainedReasoning } : {};
}

export function reasoningReplayIdentity(model: CompactionBinding["model"]): ReasoningReplayIdentity {
  const requiresCompletionsReasoningReplay =
    model.api === "openai-completions" &&
    (
      model.compat as
        | { requiresReasoningContentOnAssistantMessages?: boolean }
        | undefined
    )?.requiresReasoningContentOnAssistantMessages === true;
  return {
    api: model.api,
    provider: model.provider,
    model: model.id,
    requiresCompletionsReasoningReplay,
  };
}

/**
 * Stands in for the summary a rollover deliberately does not generate. The
 * host rejects an empty checkpoint summary, and a silent placeholder would
 * leave the model guessing why its context changed, so the rollover says so.
 */
const CONTEXT_ROLLOVER_SUMMARY = [
  "[context rollover: a new context window was started without summarizing conversation history]",
  "Earlier messages in this session are not part of this request. The complete transcript is still available to the user, and the environment is unchanged.",
  "Ask before assuming anything about work that is not visible here.",
].join("\n\n");

export async function buildContextCheckpoint(input: ContextCheckpointInput, signal: AbortSignal, retentionMode: CompactionRetentionMode): Promise<CheckpointBuild> {
  const snapshot = snapshotCheckpointInput(input);
  const { binding, enabled, strategy, throughMessageId, request: requestSnapshot } = snapshot;
  const identity = reasoningReplayIdentity(binding.model);
  const generate = (preparation: ShapedPreparation, signal: AbortSignal) =>
    (snapshot.generateText ?? generateCompactionText)(binding, preparation, signal);
  const entries = snapshot.entries;
  const summaryModel = snapshot.thinkingLevel === "omit" ? omitThinkingModel(binding.model) : binding.model;
  const stamp = binding.assistantCoordinator ? stampAssistantUserMessagesForLlm : stampUserMessagesForLlm;
  const context = buildSessionContext(entries, identity, binding.assistantCoordinator ? formatAssistantMessageTimestamp : undefined);
  const budget = snapshot.budget ?? contextBudget(binding.model, context.messages);
  const preparation = prepareContextCompactionInput(
    enabled, entries,
    budget,
    retainedUserMessageBudget(budget),
    retentionMode,
    throughMessageId,
  );
  if (!preparation.ok || !preparation.value) {
    return {
      ok: false,
      entries,
      budget,
      message: preparation.ok
        ? "No new context is available to compact"
        : preparation.error.message,
      recoverable: true,
    };
  }

  if (strategy === "fresh_window") {
    return buildRolloverCheckpoint(
      snapshot, entries,
      budget,
      preparation.value,
      throughMessageId,
    );
  }

  const prepared = preparation.value;
  const cached = await planCachedSummary({
    snapshot: binding.lengthRetry ? undefined : requestSnapshot,
    model: summaryModel,
    messages: alignRetainedReasoningIdentity(convertToLlm(stamp(normalizeToolCallPairs(context.messages))), identity),
    preparation: preparation.value,
    instructions: compactionSummaryInstructions(binding),
    contextWindow: budget.hardLimit + budget.requestHeadroom,
  });
  // PI's text serialization drops message timestamps. Match the cache prefix
  // before sizing and chunking, without stamping the durable transcript or tail.
  const textPreparation = binding.assistantCoordinator
    ? { ...preparation.value, messagesToSummarize: stampAssistantUserMessagesForLlm(preparation.value.messagesToSummarize) }
    : preparation.value;
  const summaryInput = fitSummaryInputToBudget(binding.model, textPreparation, budget);
  const chunks = !summaryInput || binding.lengthRetry === "chunks"
    ? planSummaryRequests(binding.model, textPreparation, budget)
    : undefined;
  // The range may fit in one input but still produce too much output.
  // Split only at whole message boundaries, preserving the rolling summary.
  if (binding.lengthRetry === "chunks" && chunks?.length === 1 && chunks[0].length > 1) {
    const midpoint = Math.ceil(chunks[0].length / 2);
    chunks.push(chunks[0].splice(midpoint));
  }
  if (!cached.plan && !summaryInput && !chunks) {
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: preparation.value.tokensBefore,
      message: "Compaction summary input exceeds the safe model budget",
      recoverable: true,
    };
  }

  // This comes from the frozen transcript, not the prepared (possibly already
  // compacted) context. Slice incrementally after the latest prior compaction
  // whose profile extraction completed cleanly; if an earlier extraction failed
  // or predated profile extraction, retain those turns so they can be recovered.
  const boundary = entries.findIndex((entry) => entry.id === throughMessageId);
  const end = boundary < 0 ? entries.length : boundary + 1;
  let start = 0;
  for (let i = end - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "compaction") continue;
    const details = entry.details as Record<string, unknown> | undefined;
    const extraction = details?.assistantProfileExtraction as { status?: unknown; failedChunks?: unknown } | undefined;
    if (extraction?.status === "completed" && extraction.failedChunks === 0) {
      start = i + 1;
      break;
    }
  }
  const originalMessages = entries.slice(start, end)
    .flatMap((entry) => entry.type === "message" ? [entry.message] : []);
  const profileAbort = new AbortController();
  const profileSignal = AbortSignal.any([signal, profileAbort.signal]);
  let profileTask: Promise<AssistantProfileResult | undefined> = Promise.resolve(undefined);
  let profile: AssistantProfileResult | undefined;
  let result: Awaited<ReturnType<typeof generateCompactionText>>;
  let summaryRequestFallbackReason = cached.fallbackReason;
  let summaryRequestMode = cached.plan ? "cached_suffix" : "text_fallback";
  const intermediate: string[] = [];
  const textSummary = async () => {
    signal.throwIfAborted();
    if (chunks && (!summaryInput || chunks.length > 1)) {
      return generateChunkedCompaction(generate, textPreparation, chunks, signal, intermediate);
    }
    if (summaryInput) return generate(summaryInput, signal);
    throw new Error("Compaction summary input exceeds the safe model budget");
  };
  try {
    const continuation = (async () => {
      if (!cached.plan) result = await textSummary();
      else try {
        result = await generateCachedCompaction({
            plan: cached.plan,
            preparation: prepared,
            model: summaryModel,
            models: binding.models,
            signal,
            requestOptions: (requestContext, options) => (snapshot.requestOptions ?? ((_context, options) => options))(requestContext,
              compactionRequestOptions({
                provider: binding.provider,
                sessionId: binding.sessionId,
                model: summaryModel,
                context: requestContext,
                options,
              }),
              summaryModel,
            ),
          });
      } catch (error) {
        if (signal.aborted || !(error instanceof CachedSummaryFallback)) throw error;
        // One representation downgrade only. Auth/rate-limit/transient failures
        // retain their existing bounded retry semantics; abort never falls back.
        summaryRequestMode = "text_fallback";
        summaryRequestFallbackReason = error.reason;
        result = await textSummary();
        if (result.ok) result.value.usage = addSummaryUsage(error.usage, result.value.usage);
      }
      return result;
    })();
    if (binding.assistantCoordinator && binding.assistantHistoryRecall) {
      profileTask = generateAssistantProfile({ binding, messages: originalMessages, budget, context: binding.assistantProfileContext }, profileSignal)
        .catch((): AssistantProfileResult | undefined => profileSignal.aborted ? undefined : {
          status: "failed", candidates: [], chunks: 0, failedChunks: 0, error: "provider_failed",
        });
    }
    result = await continuation;
    if (!result.ok) profileAbort.abort();
    profile = await profileTask;
    signal.throwIfAborted();
  } catch (error) {
    profileAbort.abort();
    await profileTask;
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: preparation.value.tokensBefore,
      message: error instanceof Error ? error.message : String(error),
      outputLimited: error instanceof SummaryOutputLimitError,
      recoverable: !signal.aborted && !(error instanceof Error && error.name === "AbortError"),
    };
  }
  if (!result.ok) {
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: preparation.value.tokensBefore,
      message: result.error.message,
      recoverable: result.error.code !== "aborted",
    };
  }

  if (!throughMessageId) {
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: result.value.tokensBefore,
      message: "Compaction has no durable transcript boundary",
      recoverable: false,
    };
  }
  // Keep provider-facing memory metadata out of the durable conversation
  // summary. The Host receives the structured candidates at installation time.
  const assistantMemoryCandidates = profile?.candidates ?? [];
  const summary = binding.assistantCoordinator
    ? stripCompactionMemoryEnvelope(result.value.summary)
    : preserveCheckpointEvidence({
        summary: result.value.summary,
        previousSummary: prepared.previousSummary,
        intermediate,
        messages: prepared.messagesToSummarize.slice(prepared.inheritedPromptCount ?? 0),
        retainedTail: prepared.retainedTail,
        budget,
      });
  return {
    ok: true,
    entries,
    budget,
    preparation: preparation.value,
    checkpoint: createContextCheckpoint(
      snapshot, preparation.value,
      throughMessageId,
      summary,
      addSummaryUsage(result.value.usage, profile?.usage),
      {
        ...checkpointDetails(preparation.value as ShapedPreparation),
        ...(isRecord(result.value.details) ? result.value.details : {}),
        ...(binding.assistantCoordinator ? { assistantMemoryCandidates } : {}),
        ...(profile ? { assistantProfileExtraction: {
          status: profile.status, chunks: profile.chunks, failedChunks: profile.failedChunks,
          candidateCount: profile.candidates.length,
          ...(profile.diagnostics ? { diagnostics: profile.diagnostics } : {}),
          ...(profile.error ? { error: profile.error } : {}),
          ...(profile.usage ? { usage: profile.usage } : {}),
        } } : {}),
        strategy: "summary" satisfies CompactionStrategy,
        summaryPolicy: "full_summary",
        summaryRequestMode,
        ...(summaryRequestFallbackReason ? { summaryRequestFallbackReason } : {}),
        summaryOriginalChars: result.value.summary.length,
        summaryStoredChars: summary.length,
        retainedTailMode: retentionMode,
        retainedTailShape: COMPACTION_RETAINED_TAIL_SHAPE,
        retainedTailCount: preparation.value.retainedTail.length,
        ...((preparation.value as ShapedPreparation).retainedUserMessages?.length
          ? {
              retainedUserMessageCount:
                (preparation.value as ShapedPreparation).retainedUserMessages
                  ?.length,
            }
          : {}),
        ...retainedReasoningForCheckpoint(binding.model, preparation.value),
      },
    ),
  };
}

function buildRolloverCheckpoint(
  snapshot: ContextCheckpointInput,
  entries: Entry[],
  budget: ContextBudget,
  preparation: ShapedPreparation,
  throughMessageId?: string,
): CheckpointBuild {
  if (!throughMessageId) {
    return {
      ok: false,
      entries,
      budget,
      preparation,
      tokensBefore: preparation.tokensBefore,
      message: "Compaction has no durable transcript boundary",
      recoverable: false,
    };
  }
  // Codex clears history outright. Retaining nothing is the point of this
  // family: it buys the whole window back instead of a summary's worth.
  const rollover: ShapedPreparation = {
    ...preparation,
    retainedTail: [],
    retainedUserMessages: [],
  };
  return {
    ok: true,
    entries,
    budget,
    preparation: rollover,
    checkpoint: createContextCheckpoint(
      snapshot, rollover,
      throughMessageId,
      CONTEXT_ROLLOVER_SUMMARY,
      undefined,
      {
        ...checkpointDetails(rollover),
        strategy: "fresh_window" satisfies CompactionStrategy,
        retainedTailMode: "completed_turn" satisfies CompactionRetentionMode,
      },
    ),
  };
}
