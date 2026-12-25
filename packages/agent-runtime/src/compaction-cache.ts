import { isDeepStrictEqual } from "node:util";
import { cloneSnapshot } from "./clone-snapshot.js";
import { imageContextJsonSize } from "./image-context-size.js";
import { estimateTextSizeTokens } from "./compaction-token-estimate.js";
import {
  BACKGROUND_CONTEXT,
  compact,
  estimateTokens,
  generateSummaryWithUsage,
  withAbortSignal,
  type CompactionPreparation,
} from "@earendil-works/pi-agent-core";
import {
  retryAssistantCall,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type Usage,
} from "@earendil-works/pi-ai";
import { addSummaryUsage, COMPACTION_SUMMARY_RETRY_POLICY } from "./compaction-summary-input.js";

/** Memory-only: never put provider requests/options in checkpoint details. */
export type CompactionRequestSnapshot = {
  identity: string;
  /** Input occupancy of this exact normal request, not historical usage. */
  inputTokens?: number;
  context: Context;
  /** Unreduced source lineage, paired with the exact sent context. */
  sourceMessages: Context["messages"];
  options: Pick<SimpleStreamOptions, "cacheRetention" | "sessionId" | "reasoning" | "thinkingBudgets">;
};

export function modelIdentity(model: Model<Api>): string {
  return JSON.stringify([model.provider, model.api, model.id, model.baseUrl, model.reasoning]);
}

export function captureCompactionRequest(
  model: Model<Api>, context: Context, options: SimpleStreamOptions,
  lineage?: { source: Context["messages"]; sent: Context["messages"] },
): CompactionRequestSnapshot {
  return cloneSnapshot({
    identity: modelIdentity(model),
    sourceMessages: lineage && lineage.sent.length <= context.messages.length &&
      lineage.sent.every((message, i) => isDeepStrictEqual(message, context.messages[i]))
      ? [...lineage.source, ...context.messages.slice(lineage.sent.length)]
      : context.messages,
    context: {
      ...context,
      // Agent passes executable AgentTools here. Clone every provider-facing
      // Tool field, never the host execute callback or agent-only metadata.
      ...(context.tools ? { tools: context.tools.map(({ name, description, parameters, constrainedSampling }) => ({
        name, description, parameters,
        ...(constrainedSampling === undefined ? {} : { constrainedSampling }),
      })) } : {}),
    },
    // Allowlist excludes API keys, authorization headers, callbacks and signals.
    options: {
      cacheRetention: options.cacheRetention,
      sessionId: options.sessionId,
      reasoning: options.reasoning,
      thinkingBudgets: options.thinkingBudgets,
    },
  });
}

export type CachedSummaryPlan = {
  context: Context;
  options: SimpleStreamOptions;
};
export type CachedSummaryDecision =
  | { plan: CachedSummaryPlan; fallbackReason?: never }
  | { plan?: never; fallbackReason: string };

/**
 * Capture the production template with EMPTY history. Keep it whole (including
 * its empty conversation envelope), rather than splitting private SDK strings.
 * No model call, duplicate history serialization or synthetic assistant reply.
 */
async function summaryTemplate(preparation: CompactionPreparation, model: Model<Api>, instructions: string) {
  let captured: { context: Context; options: SimpleStreamOptions } | undefined;
  const capturedTemplate = new Error("summary template captured");
  try {
    // The public wrapper reaches generateSummaryWithRequest internally; its
    // callback variant is not exported by pi-agent-core 0.85.1.
    const models = { completeSimple: async (_model: Model<Api>, context: Context, options: SimpleStreamOptions) => {
      captured = { context, options };
      throw capturedTemplate;
    } } as unknown as Models;
    await generateSummaryWithUsage([], models, model,
      preparation.settings.reserveTokens, instructions, preparation.previousSummary,
      "off", undefined, undefined, BACKGROUND_CONTEXT);
  } catch (error) {
    if (error !== capturedTemplate) throw error;
  }
  if (!captured) throw new Error("Summary template was not captured");
  return captured;
}

export function matchesRequestSource(snapshot: CompactionRequestSnapshot, messages: Context["messages"]): boolean {
  const source = snapshot.sourceMessages;
  return source.length > 0 && source.length <= messages.length &&
    source.every((message, i) => isDeepStrictEqual(message, messages[i]));
}

export function requestBranchFits(
  snapshot: CompactionRequestSnapshot, context: Context, maxTokens: number, contextWindow: number,
): boolean {
  // A finite positive measurement belongs to this exact captured request:
  // it already includes its system/tools and old images. Estimate ONLY the
  // appended boundary delta and request suffix in that case, not the old
  // image allowance again. This does not change the configured context window.
  // Without trusted usage, conservatively estimate the complete request.
  const measuredInput = snapshot.inputTokens;
  const hasMeasuredInput = typeof measuredInput === "number" &&
    Number.isFinite(measuredInput) && measuredInput > 0;
  const estimatedContext: Context = hasMeasuredInput
    ? { messages: context.messages.slice(snapshot.context.messages.length) }
    : context;
  const { length, nonAscii } = imageContextJsonSize(estimatedContext);
  const imageCount = estimatedContext.messages.reduce((count, message) => count +
    (Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0), 0);
  // Newly appended images have no measured cost yet: keep their full byte
  // estimate and conservative per-image allowance, including without usage.
  const estimatedInput = (hasMeasuredInput ? measuredInput : 0) + Math.max(
    estimateTextSizeTokens({ length, nonAscii }) + imageCount * 16_384,
    estimatedContext.messages.reduce((total, message) => total + estimateTokens(message), 0),
  );
  return Number.isFinite(contextWindow) && maxTokens > 0 && estimatedInput + maxTokens + 2_048 < contextWindow;
}

export async function planCachedSummary(input: {
  snapshot?: CompactionRequestSnapshot;
  model: Model<Api>;
  /** Frozen, converted messages at the compaction boundary, never live state. */
  messages: Context["messages"];
  preparation: CompactionPreparation;
  instructions: string;
  contextWindow: number;
}): Promise<CachedSummaryDecision> {
  // Clone before the first await: a later turn cannot contaminate this request.
  if (!input.snapshot) return { fallbackReason: "no_request_snapshot" };
  const snapshot = cloneSnapshot(input.snapshot);
  const messages = cloneSnapshot(input.messages);
  if (snapshot.identity !== modelIdentity(input.model)) return { fallbackReason: "model_mismatch" };
  if (snapshot.options.cacheRetention === "none") return { fallbackReason: "cache_disabled" };
  const source = snapshot.sourceMessages;
  if (!matchesRequestSource(snapshot, messages)) {
    // Validate durable ownership against unreduced lineage, never against the
    // shortened tool/thinking payload. Unknown extension rewrites fail closed.
    return { fallbackReason: "snapshot_prefix_mismatch" };
  }
  const template = await summaryTemplate(input.preparation, input.model, input.instructions);
  const suffix = [
    template.context.systemPrompt,
    "Summarize the conversation messages above. The empty conversation envelope below is only a format template; the history is above, not missing. Include the previous summary when supplied. Only write the summary; do not call or execute any tools, and do not continue the task.",
    ...template.context.messages.flatMap((message) => typeof message.content === "string"
      ? [message.content]
      : message.content.filter((block) => block.type === "text").map((block) => block.text)),
  ].join("\n\n");
  const context: Context = {
    ...snapshot.context,
    messages: [
      ...snapshot.context.messages,
      ...messages.slice(source.length),
      { role: "user", content: [{ type: "text", text: suffix }], timestamp: Date.now() },
    ],
  };
  const maxTokens = template.options.maxTokens ?? input.model.maxTokens;
  if (!requestBranchFits(snapshot, context, maxTokens, input.contextWindow)) {
    return { fallbackReason: "insufficient_capacity" };
  }
  return { plan: {
    context,
    options: { ...snapshot.options, maxTokens },
  } };
}

export function validateCompactionResponse(response: AssistantMessage, signal?: AbortSignal): void {
  if (signal?.aborted || response.stopReason === "aborted") {
    throw Object.assign(new Error(response.errorMessage || "Compaction summary aborted"), { name: "AbortError" });
  }
  if (["length", "error"].includes(response.stopReason)) {
    throw new Error(response.errorMessage || `Compaction summary stopped: ${response.stopReason}`);
  }
  if (response.content.some((block) => block.type === "toolCall") || response.stopReason === "toolUse") {
    throw new Error("Compaction summary attempted a tool call");
  }
  if (!response.content.some((block) => block.type === "text" && block.text.trim())) {
    throw new Error("Compaction summary is empty");
  }
}

/** Only deterministic representation failures warrant one text downgrade. */
export class CachedSummaryFallback extends Error {
  constructor(public readonly reason: string, public readonly usage?: Usage) {
    super(reason);
  }
}

export function cachedSummaryFailureReason(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (/context.{0,30}(?:length|limit|exceed|large)|maximum.{0,20}tokens|too many tokens/i.test(message)) return "cached_context_limit";
  if (/413|payload.{0,20}(?:large|limit)|request.{0,20}(?:large|body.{0,10}limit)|image.{0,40}(?:unsupported|not supported|large|limit|invalid)|(?:unsupported|invalid).{0,20}image/i.test(message)) return "cached_body_or_image_rejected";
  if (/summary attempted a tool call/.test(message)) return "cached_tool_call";
  if (/summary is empty/.test(message)) return "cached_empty_summary";
  return undefined;
}

/** Same production result/file-operation handling; only the request changes. */
export async function generateCachedCompaction(input: {
  plan: CachedSummaryPlan;
  preparation: CompactionPreparation;
  model: Model<Api>;
  models: Models;
  signal: AbortSignal;
  requestOptions: (context: Context, options: SimpleStreamOptions) => SimpleStreamOptions;
}): Promise<Awaited<ReturnType<typeof compact>>> {
  const { plan, preparation, model, models, signal } = input;
  const options = input.requestOptions(plan.context, { ...plan.options, signal });
  let consumedUsage: Usage | undefined;
  const request: Models["completeSimple"] = async () => {
    signal.throwIfAborted();
    try {
      const response = await retryAssistantCall(async () => {
        const reply = await models.completeSimple(model, plan.context, options);
        if (reply.usage && [reply.usage.input, reply.usage.output, reply.usage.cacheRead, reply.usage.cacheWrite].some((n) => n > 0)) {
          consumedUsage = addSummaryUsage(consumedUsage, reply.usage);
        }
        if (reply.stopReason === "error") {
          const reason = cachedSummaryFailureReason(reply.errorMessage);
          if (reason) throw new CachedSummaryFallback(reason, consumedUsage);
        }
        return reply;
      }, COMPACTION_SUMMARY_RETRY_POLICY, signal);
      signal.throwIfAborted();
      if (response.stopReason === "length") {
        throw new CachedSummaryFallback("cached_summary_length", consumedUsage);
      }
      validateCompactionResponse(response, signal);
      return response;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      if (error instanceof CachedSummaryFallback) throw error;
      const reason = cachedSummaryFailureReason(error);
      if (reason) throw new CachedSummaryFallback(reason, consumedUsage);
      throw error;
    }
  };
  const requestModels = new Proxy(models, {
    get: (target, property, receiver) => property === "completeSimple"
      ? request : Reflect.get(target, property, receiver),
  });
  // SDK's cacheRetention:none applies only to the intercepted call. The real
  // request above uses the captured normal options and owns its retry policy.
  return compact({
    ...preparation, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false,
  }, requestModels, model, undefined, "off", undefined, undefined,
  withAbortSignal(signal, BACKGROUND_CONTEXT));
}
