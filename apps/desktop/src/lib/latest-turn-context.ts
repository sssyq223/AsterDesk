import type {
  AgentStatus,
  AgentContextDiagnostics,
  ContextCompactionMark,
  MessageUsage,
  ModelInfo,
  ProviderPublic,
  UiMessage,
} from "@asterdesk/shared";
import {
  assistantTurnResponseDuration,
  assistantTurnResponseOutputIsEstimated,
  assistantTurnResponseGenerationTokens,
  assistantTurnTools,
  assistantTurnUsage,
  buildTranscriptEntries,
  type AssistantTurnEntry,
} from "./assistant-turns";
import type { CSSProperties } from "react";
import { calculateTurnCacheRate } from "./turn-cache-usage";
import {
  contextUsageFromTokens,
  latestMessageUsage,
  resolveContextWindow,
} from "./context-usage";

export type LatestTurnContextInspector = {
  usage?: MessageUsage;
  turnUsage?: MessageUsage;
  /** All parent requests in the latest user turn, including before compaction. */
  turnCacheRate?: number;
  contextWindow: number;
  /** Runtime's history estimate while a turn is actively compacting or settling. */
  contextTokens?: number;
  contextUsageState?: AgentStatus["contextUsageState"];
  contextImageCount?: number;
  contextDiagnostics?: AgentContextDiagnostics;
  tools: UiMessage[];
  responseDurationMs?: number;
  responseGenerationTokens?: number;
  responseOutputEstimated: boolean;
};

type ContextStyle = CSSProperties & { "--pi-context-used-ratio": number };

/** Omit unknown values so CSS fallbacks work. A confirmed empty window is a real zero. */
export function composerContextStyle(
  inspector: Pick<LatestTurnContextInspector, "contextTokens" | "contextWindow"> | undefined,
): ContextStyle | undefined {
  if (!inspector) return;
  const { contextTokens, contextWindow } = inspector;
  if (contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens < 0 ||
      !Number.isFinite(contextWindow) || contextWindow < 1) return;
  return { "--pi-context-used-ratio": contextUsageFromTokens(contextTokens, contextWindow).usedRatio };
}

/**
 * The composer inspector always mirrors the newest assistant turn that
 * reported usage, so a later streaming turn without totals does not steal
 * the previous ring's tools or throughput.
 */
export function latestTurnContextInspector(
  messages: UiMessage[],
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
  compactions: readonly ContextCompactionMark[] = [],
  activeRuntimeStatus?: Pick<AgentStatus, "isRunning" | "contextWindow" | "contextUsageState" | "contextDisplayTokens"> & {
    contextTokens?: number;
    contextImageCount?: number;
    contextDiagnostics?: AgentContextDiagnostics;
  },
): LatestTurnContextInspector | undefined {
  // Delegate rows carry their own usage; remaining capacity is a parent-session
  // number, so those snapshots must not steal the composer ring.
  const parentMessages = messages.filter((message) => !message.parentToolCallId);
  // The visible transcript places an automatic compaction between processing
  // blocks, and usage accounting must start a fresh turn after the checkpoint.
  // Otherwise the inspector adds the pre-compaction request to the post-
  // compaction request and reports a false growing total.
  const latestCompaction = compactions.findLast(mark => !mark.phase);
  const compactionIndex = latestCompaction
    ? parentMessages.findIndex(
        (message) => message.id === (latestCompaction.contextThroughMessageId ?? latestCompaction.throughMessageId),
      )
    : -1;
  const currentMessages =
    compactionIndex >= 0
      ? parentMessages.slice(compactionIndex + 1)
      : parentMessages;
  const latestUsage =
    latestMessageUsage(currentMessages) ?? latestMessageUsage(parentMessages);
  // Request accounting may arrive after an authoritative occupancy estimate.

  const turns = buildTranscriptEntries(
    currentMessages,
    [],
  ).entries.filter(
    (entry): entry is AssistantTurnEntry => entry.kind === "assistant-turn",
  );
  const latestTurn =
    [...turns].reverse().find((turn) => assistantTurnUsage(turn)) ??
    turns.at(-1);
  const latestUsageMessage = [...currentMessages]
    .reverse()
    .find((message) => message.usage) ??
    [...parentMessages].reverse().find((message) => message.usage);
  // A runtime snapshot stays authoritative after the turn settles too. This
  // keeps one occupancy source while a background checkpoint is merely
  // prepared; `persistCheckpoint` replaces it once, when the new window is
  // actually installed. The selected session model may already be staged for
  // the next turn, so switching back to catalog usage here would also mix two
  // different window sizes.
  const runtimeContextWindow =
    activeRuntimeStatus &&
    typeof activeRuntimeStatus.contextWindow === "number" &&
    Number.isFinite(activeRuntimeStatus.contextWindow) &&
    activeRuntimeStatus.contextWindow > 0
      ? Math.round(activeRuntimeStatus.contextWindow)
      : undefined;
  // `actual` publishes the durable occupancy: the same ledger that decides
  // automatic compaction. The provider only reports what one reduced request
  // carried, so its usage systematically understates the retained transcript
  // and could never climb to the threshold.
  //
  // 90% is where a compaction is *requested*, not where the number stops.
  // Compaction runs asynchronously while the turn continues, so this state
  // (and the ledger) keeps growing past the threshold and the ring follows it.
  //
  // `awaiting` is the checkpoint install: the working message set was just
  // replaced, so the new ledger is already small. Hold the last confirmed
  // value for that moment and let the next confirmed request perform the single
  // drop, instead of dropping at install and then drifting again.
  // A snapshot without a usage state is a cold read, not a live transition: it
  // carries the durable ledger directly.
  const usageState = activeRuntimeStatus?.contextUsageState;
  const displayTokens = usageState === undefined
    ? activeRuntimeStatus?.contextTokens
    : usageState === "estimated"
      ? undefined
      : usageState === "actual"
        ? activeRuntimeStatus?.contextTokens ?? activeRuntimeStatus?.contextDisplayTokens
        : activeRuntimeStatus?.contextDisplayTokens;
  const runtimeContextTokens = typeof displayTokens === "number" && Number.isFinite(displayTokens) && displayTokens >= 0
    ? Math.round(displayTokens) : undefined;
  if (!latestUsage && (runtimeContextWindow === undefined ||
    (runtimeContextTokens === undefined && !activeRuntimeStatus?.contextUsageState))) return undefined;
  // Request usage (including the historical maximum) is not a reconstruction
  // estimate. Missing runtime/cache data stays unknown instead of inventing
  // capacity from whichever history page happens to be loaded.

  return {
    // Occupancy and provider cache/input/output use this last request.
    // turnUsage remains the visual-turn sum for completed-turn speed.
    usage: latestUsage,
    turnCacheRate: calculateTurnCacheRate(parentMessages),
    turnUsage:
      (latestTurn ? assistantTurnUsage(latestTurn) : undefined) ?? latestUsage,
    contextWindow:
      runtimeContextWindow ??
      resolveContextWindow(
        latestUsageMessage?.providerId,
        latestUsageMessage?.modelId,
        providerModels,
        providers,
      ),
    contextTokens: runtimeContextWindow !== undefined ? runtimeContextTokens : undefined,
    contextUsageState: activeRuntimeStatus?.contextUsageState,
    contextImageCount: activeRuntimeStatus?.contextImageCount,
    contextDiagnostics: activeRuntimeStatus?.contextDiagnostics,
    tools: latestTurn ? assistantTurnTools(latestTurn) : [],
    responseDurationMs: latestTurn
      ? assistantTurnResponseDuration(latestTurn)
      : undefined,
    responseGenerationTokens: latestTurn
      ? assistantTurnResponseGenerationTokens(latestTurn)
      : undefined,
    responseOutputEstimated: latestTurn
      ? assistantTurnResponseOutputIsEstimated(latestTurn)
      : false,
  };
}
