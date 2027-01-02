import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@asterdesk/shared";
import { buildProviderModel, copilotRequestHeaders, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";
import { captureProviderResponse, createProviderRetryStream, isTransientProviderRetryCode, PROVIDER_RATE_LIMIT_MAX_RETRIES, PROVIDER_TRANSIENT_MAX_RETRIES } from "./provider-retry.js";
import { isRecord, RUN_LIMITS } from "./plugin-run-protocol.js";

export type RunStream = (model: Model<Api>, context: Context, options: SimpleStreamOptions) => AssistantMessageEventStream;
export type RunModelReply = { stream: AssistantMessageEventStream; usageKnown: () => boolean; retried: () => boolean };

/** Track reported usage separately: pi initializes absent provider counters to zero. */
function reportedUsage(onUsage: (input: boolean, output: boolean) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  const inspect = (value: unknown) => {
    if (!isRecord(value)) return;
    const usage = isRecord(value.usage) ? value.usage : isRecord(value.usageMetadata) ? value.usageMetadata : undefined;
    if (usage) {
      const valid = (keys: string[]) => keys.some(key => typeof usage[key] === "number" && Number.isSafeInteger(usage[key]) && Number(usage[key]) >= 0);
      onUsage(valid(["input", "input_tokens", "prompt_tokens", "promptTokenCount"]), valid(["output", "output_tokens", "completion_tokens", "candidatesTokenCount"]));
    }
    if (isRecord(value.message)) inspect(value.message);
    if (isRecord(value.response)) inspect(value.response);
  };
  const line = (text: string) => {
    const raw = text.startsWith("data:") ? text.slice(5).trim() : text.trim();
    if (!raw.startsWith("{")) return;
    try { inspect(JSON.parse(raw)); } catch { /* Non-JSON stream metadata is not usage. */ }
  };
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      pending += decoder.decode(chunk, { stream: true });
      if (Buffer.byteLength(pending) > RUN_LIMITS.frameBytes) throw new Error("PROVIDER_FRAME_LIMIT");
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        line(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
    },
    flush() { pending += decoder.decode(); line(pending); },
  });
}

export function createRunModel(provider: RuntimeProviderConfig, thinkingLevel: ThinkingLevel, streamOverride?: RunStream) {
  const model = { ...buildProviderModel(provider), webSearch: false };
  const models = createProviderModels(provider, model);
  const streamSimple = streamOverride ?? ((m, c, o) => models.streamSimple(m, c, o));
  return {
    model,
    request(context: Context, signal: AbortSignal, maxTokens: number | undefined, boundary: () => Promise<void>): RunModelReply {
      let status: number | undefined;
      let headers: Record<string, string> | undefined;
      let inputKnown = false;
      let outputKnown = false;
      let retried = false;
      let rateRetries = 0;
      let transientRetries = 0;
      const fetchWithUsage: typeof fetch = async (url, init) => {
        const response = await globalThis.fetch(url, init);
        if (!response.body) return response;
        return new Response(response.body.pipeThrough(reportedUsage((input, output) => {
          inputKnown ||= input;
          outputKnown ||= output;
        })), { status: response.status, statusText: response.statusText, headers: response.headers });
      };
      const options = withProviderHeaders({
        signal, maxRetries: 0, transport: "sse" as const,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
        fetch: captureProviderResponse(fetchWithUsage, response => { status = response?.status; headers = response?.headers; }),
      }, mergeProviderHeaders(copilotRequestHeaders(provider, context), provider.headers));
      const stream = createProviderRetryStream(model, context, options, async retryOptions => {
        await boundary();
        return streamSimple(model, context, retryOptions);
      }, {
        // Unknown failed-attempt usage cannot safely consume a cumulative budget.
        preserveOutputLimit: true,
        claim(error, phase) {
          if (maxTokens !== undefined || phase !== "request" || !error.retriable) return undefined;
          if (error.code === "PROVIDER_RATE_LIMITED" && rateRetries < PROVIDER_RATE_LIMIT_MAX_RETRIES) return ++rateRetries;
          if (isTransientProviderRetryCode(error.code) && transientRetries < PROVIDER_TRANSIENT_MAX_RETRIES) return ++transientRetries;
          return undefined;
        },
        headers: () => headers,
        status: () => status,
        onRetry() { retried = true; inputKnown = false; outputKnown = false; },
      });
      return { stream, usageKnown: () => Boolean(streamOverride) || (inputKnown && outputKnown), retried: () => retried };
    },
  };
}
