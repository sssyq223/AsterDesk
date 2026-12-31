import {
  effectiveContextWindow,
  modelIdsMatch,
  type ContextUsageDisplay,
  type MessageUsage,
  type ModelBinding,
  type ModelInfo,
  type ProviderPublic,
  type ToolTokenUsage,
  type UiMessage,
} from "@asterdesk/shared";

export const DEFAULT_CONTEXT_WINDOW = 128_000;

function positiveTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

export function responseGenerationTokenCount(
  usage: Pick<MessageUsage, "outputTokens" | "reasoningTokens">,
): number {
  return positiveTokenCount(usage.outputTokens) + positiveTokenCount(usage.reasoningTokens);
}

export function usageTokenTotal(usage: MessageUsage): number {
  const reportedTotal = positiveTokenCount(usage.totalTokens);
  if (reportedTotal > 0) return reportedTotal;
  return positiveTokenCount(usage.inputTokens) + positiveTokenCount(usage.outputTokens);
}

/**
 * Occupancy of one model request, matching OpenCode's context widget:
 * `input + output + reasoning + cache.read + cache.write` on that request.
 * Cache reads from earlier tool-loop calls are not occupancy.
 */
export function contextOccupancyTokens(usage: MessageUsage): number {
  const occupancy =
    positiveTokenCount(usage.inputTokens) +
    positiveTokenCount(usage.outputTokens) +
    positiveTokenCount(usage.reasoningTokens) +
    positiveTokenCount(usage.cacheReadTokens) +
    positiveTokenCount(usage.cacheWriteTokens);
  return occupancy > 0 ? occupancy : usageTokenTotal(usage);
}

export function latestMessageUsage(messages: UiMessage[]): MessageUsage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].usage) return messages[index].usage;
  }
  return undefined;
}

/**
 * A request-local history reduction may make a later provider usage much
 * smaller even though the complete transcript still occupies the same durable
 * context generation. Use the strongest request snapshot as the restore-time
 * floor; an installed compaction resets the caller's message slice.
 */
export function durableMessageContextTokens(messages: UiMessage[]): number | undefined {
  let strongest = 0;
  for (const message of messages) {
    if (!message.usage) continue;
    strongest = Math.max(strongest, contextOccupancyTokens(message.usage));
  }
  return strongest > 0 ? strongest : undefined;
}

function modelContextWindow(model: ModelInfo | undefined): number | undefined {
  const value = positiveTokenCount(model?.contextWindow);
  return value > 0 ? value : undefined;
}

function providerContextWindow(provider: ProviderPublic | undefined): number | undefined {
  const value = positiveTokenCount(provider?.contextWindow);
  return value > 0 ? value : undefined;
}

/**
 * The saved binding for a model, reduced to the fields the window resolver
 * needs. The provenance travels with the value, so a catalog snapshot follows
 * models.dev while a hand-edited number stays the user's.
 */
function bindingContextWindow(
  provider: ProviderPublic | undefined,
  modelId: string | undefined,
): Pick<ModelBinding, "contextWindow" | "contextWindowSource"> | undefined {
  if (!provider || !modelId) return undefined;
  const binding = provider.models?.find((candidate) =>
    modelIdsMatch(candidate.id, modelId),
  );
  if (!binding) return undefined;
  const value = positiveTokenCount(binding.contextWindow);
  return value > 0
    ? {
        contextWindow: value,
        contextWindowSource: binding.contextWindowSource,
      }
    : undefined;
}

export function resolveContextWindow(
  providerId: string | undefined,
  modelId: string | undefined,
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
): number {
  const provider = providers.find((candidate) => candidate.id === providerId);
  const catalogModel = modelId
    ? providerId
      ? providerModels[providerId]?.find((model) => modelIdsMatch(model.modelId, modelId))
      : Object.values(providerModels)
          .flat()
          .find((model) => modelIdsMatch(model.modelId, modelId))
    : undefined;
  const catalogWindow = modelContextWindow(catalogModel);
  const configured = bindingContextWindow(provider, modelId);
  const configuredWindow = effectiveContextWindow(
    catalogWindow,
    configured?.contextWindow,
    configured?.contextWindowSource,
  );
  if (configuredWindow) return configuredWindow;

  const providerWindow = providerContextWindow(provider);
  return providerWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export type ContextUsage = {
  usedTokens: number;
  remainingTokens: number;
  usedRatio: number;
  remainingRatio: number;
  usedPercent: number;
  remainingPercent: number;
};

export function calculateContextUsage(
  usage: MessageUsage,
  contextWindow: number,
  runtimeContextTokens?: number,
): ContextUsage {
  const hasRuntimeContext =
    typeof runtimeContextTokens === "number" &&
    Number.isFinite(runtimeContextTokens) &&
    runtimeContextTokens >= 0;
  const usedTokens = hasRuntimeContext
    ? Math.max(0, Math.round(runtimeContextTokens))
    : contextOccupancyTokens(usage);
  return contextUsageFromTokens(usedTokens, contextWindow);
}

/** Shared geometry for the capacity ring and theme. Inputs are display tokens, not billing totals. */
export function contextUsageFromTokens(usedTokens: number, contextWindow: number): ContextUsage {
  const safeWindow = positiveTokenCount(contextWindow) || DEFAULT_CONTEXT_WINDOW;
  const usedRatio = Math.min(1, usedTokens / safeWindow);
  const remainingRatio = 1 - usedRatio;
  const usedPercent =
    usedTokens > 0 ? Math.max(1, Math.round(usedRatio * 100)) : 0;

  return {
    usedTokens,
    remainingTokens: Math.max(0, safeWindow - usedTokens),
    usedRatio,
    remainingRatio,
    usedPercent,
    remainingPercent: 100 - usedPercent,
  };
}

/**
 * Which figure the composer ring and its summary lead with (D398). Absent or
 * unrecognised values keep the remaining-capacity default, so a persisted
 * typo never blanks the trigger.
 */
export function resolveContextUsageDisplay(value: unknown): ContextUsageDisplay {
  return value === "used" ? "used" : "remaining";
}

export type ContextUsageView = {
  display: ContextUsageDisplay;
  /** Percentage the trigger, heading, and popover lead with. */
  percent: number;
  /** Token count matching `percent`. */
  tokens: number;
  /** Ring arc fill, 0–1, matching `percent`. */
  ratio: number;
};

/**
 * Pick the leading percentage/token pair for the configured display mode.
 * Capacity colors stay on `ContextUsage.remainingPercent` in both modes, so
 * "used 78%" still warns when only 22% is left.
 */
export function contextUsageView(
  usage: ContextUsage,
  display: ContextUsageDisplay,
): ContextUsageView {
  return display === "used"
    ? {
        display,
        percent: usage.usedPercent,
        tokens: usage.usedTokens,
        ratio: usage.usedRatio,
      }
    : {
        display,
        percent: usage.remainingPercent,
        tokens: usage.remainingTokens,
        ratio: usage.remainingRatio,
      };
}

function serializedLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return String(value).length;
  }
}

/**
 * Estimate the context footprint of a historical tool row when it predates
 * runtime-provided usage metadata. The runtime uses the same four characters
 * per token heuristic for its durable estimate.
 */
export function estimateToolTokenUsage(
  message: Pick<UiMessage, "toolName" | "toolArgs" | "toolResult" | "content">,
): ToolTokenUsage {
  const argumentChars = serializedLength({
    tool: message.toolName ?? "",
    arguments: message.toolArgs ?? null,
  });
  const resultChars = serializedLength(
    message.toolResult ?? message.content ?? "",
  );
  const argumentTokens = Math.ceil(argumentChars / 4);
  const resultTokens = Math.ceil(resultChars / 4);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

export function toolTokenUsage(message: UiMessage): ToolTokenUsage {
  return message.toolUsage ?? estimateToolTokenUsage(message);
}

export type ToolTokenUsageSummary = {
  toolName?: string;
  callCount: number;
  argumentTokens: number;
  resultTokens: number;
  totalTokens: number;
  durationMs?: number;
  estimated: true;
};

function toolDuration(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Group repeated tool calls while preserving first-seen execution order. */
export function aggregateToolTokenUsage(
  messages: UiMessage[],
): ToolTokenUsageSummary[] {
  const groups = new Map<string, ToolTokenUsageSummary>();

  for (const message of messages) {
    const toolName = message.toolName?.trim() || undefined;
    const key = toolName ?? "__unknown_tool__";
    const usage = toolTokenUsage(message);
    const durationMs = toolDuration(message.toolDurationMs);
    const existing = groups.get(key);

    if (existing) {
      existing.callCount += 1;
      existing.argumentTokens += usage.argumentTokens;
      existing.resultTokens += usage.resultTokens;
      existing.totalTokens += usage.totalTokens;
      if (durationMs !== undefined) {
        existing.durationMs = (existing.durationMs ?? 0) + durationMs;
      }
      continue;
    }

    groups.set(key, {
      toolName,
      callCount: 1,
      argumentTokens: usage.argumentTokens,
      resultTokens: usage.resultTokens,
      totalTokens: usage.totalTokens,
      durationMs,
      estimated: true,
    });
  }

  return [...groups.values()];
}

export function calculateTokenRate(
  generationTokens: number,
  responseDurationMs: number | undefined,
): number | undefined {
  if (
    !Number.isFinite(generationTokens) ||
    generationTokens <= 0 ||
    !Number.isFinite(responseDurationMs) ||
    responseDurationMs === undefined ||
    responseDurationMs <= 0
  ) {
    return undefined;
  }
  return Math.round(generationTokens / (responseDurationMs / 1000));
}

/**
 * Estimate visible assistant output when an interrupted provider response does
 * not include final usage. This mirrors the runtime's durable fallback.
 */
export function estimateResponseOutputTokens(
  message: Pick<UiMessage, "content" | "thinking">,
): number | undefined {
  const visible = `${message.thinking ?? ""}${message.content ?? ""}`.trim();
  return visible ? Math.max(1, Math.ceil(Array.from(visible).length / 4)) : undefined;
}

/** Add the timing metadata needed to show throughput immediately after stop. */
export function settleStoppedAssistantMetrics(
  message: UiMessage,
  stoppedAtMs = Date.now(),
): UiMessage {
  const createdAtMs = Date.parse(message.createdAt);
  const responseDurationMs =
    message.responseDurationMs ??
    (Number.isFinite(createdAtMs) ? Math.max(1, stoppedAtMs - createdAtMs) : undefined);
  const responseOutputTokens =
    message.usage && responseGenerationTokenCount(message.usage) > 0
      ? message.responseOutputTokens
      : message.responseOutputTokens ?? estimateResponseOutputTokens(message);

  return {
    ...message,
    responseDurationMs,
    responseOutputTokens,
  };
}

/**
 * Calculate the provider-reported prompt cache hit rate.
 * Normalized provider usage separates uncached input, cache reads and cache
 * writes. Cache creation is input that was not served from an existing cache.
 */
export function calculateCacheRate(
  inputTokens: number,
  cacheReadTokens: number | undefined,
  cacheWriteTokens = 0,
): number | undefined {
  if (
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    cacheReadTokens === undefined ||
    !Number.isFinite(cacheReadTokens) ||
    cacheReadTokens < 0 ||
    !Number.isFinite(cacheWriteTokens) ||
    cacheWriteTokens < 0
  ) {
    return undefined;
  }

  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return undefined;
  return Math.round((cacheReadTokens / promptTokens) * 100);
}
