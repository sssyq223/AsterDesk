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
  assistantTurnResponseOutputTokens,
  assistantTurnTools,
  assistantTurnUsage,
  buildTranscriptEntries,
  type AssistantTurnEntry,
} from "./assistant-turns";
import { latestMessageUsage, resolveContextWindow } from "./context-usage";

export type LatestTurnContextInspector = {
  usage: MessageUsage;
  turnUsage: MessageUsage;
  contextWindow: number;
  /** Runtime's history estimate while a turn is actively compacting or settling. */
  contextTokens?: number;
  contextDiagnostics?: AgentContextDiagnostics;
  tools: UiMessage[];
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
};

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
  activeRuntimeStatus?: Pick<AgentStatus, "isRunning" | "contextWindow"> & {
    contextTokens?: number;
    contextDiagnostics?: AgentContextDiagnostics;
  },
): LatestTurnContextInspector | undefined {
  // Delegate rows carry their own usage; remaining capacity is a parent-session
  // number, so those snapshots must not steal the composer ring.
  const parentMessages = messages.filter((message) => !message.parentToolCallId);
  // The visible transcript deliberately keeps an automatic compaction inside
  // one processing block, but usage accounting must start a fresh turn after
  // the checkpoint. Otherwise the inspector adds the pre-compaction request to
  // the post-compaction request and reports a false growing total.
  const latestCompaction = compactions.at(-1);
  const compactionIndex = latestCompaction
    ? parentMessages.findIndex(
        (message) => message.id === latestCompaction.throughMessageId,
      )
    : -1;
  const currentMessages =
    compactionIndex >= 0
      ? parentMessages.slice(compactionIndex + 1)
      : parentMessages;
  const latestUsage =
    latestMessageUsage(currentMessages) ?? latestMessageUsage(parentMessages);
  if (!latestUsage) return undefined;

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
  // While a turn is active, the runtime's resolved model budget is authoritative.
  // The selected session model may already be staged for the next turn.
  const activeContextWindow =
    activeRuntimeStatus?.isRunning &&
    typeof activeRuntimeStatus.contextWindow === "number" &&
    Number.isFinite(activeRuntimeStatus.contextWindow) &&
    activeRuntimeStatus.contextWindow > 0
      ? Math.round(activeRuntimeStatus.contextWindow)
      : undefined;
  const activeContextTokens =
    activeRuntimeStatus?.isRunning &&
    typeof activeRuntimeStatus.contextTokens === "number" &&
    Number.isFinite(activeRuntimeStatus.contextTokens) &&
    activeRuntimeStatus.contextTokens >= 0
      ? Math.round(activeRuntimeStatus.contextTokens)
      : undefined;

  return {
    // Occupancy and provider cache/input/output use this last request.
    // turnUsage remains the visual-turn sum for completed-turn speed.
    usage: latestUsage,
    turnUsage:
      (latestTurn ? assistantTurnUsage(latestTurn) : undefined) ?? latestUsage,
    contextWindow:
      activeContextWindow ??
      resolveContextWindow(
        latestUsageMessage?.providerId,
        latestUsageMessage?.modelId,
        providerModels,
        providers,
      ),
    contextTokens: activeContextTokens,
    contextDiagnostics: activeRuntimeStatus?.contextDiagnostics,
    tools: latestTurn ? assistantTurnTools(latestTurn) : [],
    responseDurationMs: latestTurn
      ? assistantTurnResponseDuration(latestTurn)
      : undefined,
    responseOutputTokens: latestTurn
      ? assistantTurnResponseOutputTokens(latestTurn)
      : undefined,
    responseOutputEstimated: latestTurn
      ? assistantTurnResponseOutputIsEstimated(latestTurn)
      : false,
  };
}
