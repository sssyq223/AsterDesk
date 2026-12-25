import { isContextOverflow, type Api, type AssistantMessage, type Context, type Model, type Models, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import { cloneSnapshot } from "./clone-snapshot.js";
import { matchesRequestSource, modelIdentity, requestBranchFits, type CompactionRequestSnapshot } from "./compaction-cache.js";
import { compactionRequestOptions } from "./compaction-request.js";
import { waitForCompaction } from "./context-compaction.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { mergeProviderHeaders } from "./provider-headers.js";
import { omitThinkingModel } from "./thinking-level.js";

const TIMEOUT_MS = 10_000;
const MIN_CONFIDENCE = 0.8;
const PREDICTION_PROMPT = [
  "Predict the next message the user is likely to type, in their own language and tone, grounded in the latest reply.",
  "Do not answer as the assistant, continue the task, reveal private context or call tools. Never invent facts, approvals, consent or permissions.",
  'Return only a JSON object with exactly two fields: "suggestion" (one line of user text, at most 120 characters) and "confidence" (a number from 0 to 1).',
  "Estimate how likely the user is to type this specific follow-up, not how helpful it might be. Score lower when multiple next steps are plausible.",
  'If uncertain, if no follow-up is likely, or if the next step would require approval, return {"suggestion":"","confidence":0}.',
].join("\n");

function completeReply(reply: AssistantMessage, model: Model<Api>): boolean {
  return reply.role === "assistant" && reply.stopReason === "stop" && !reply.errorMessage &&
    !reply.deferred && reply.endTurn !== false && reply.model === model.id && reply.api === model.api &&
    reply.provider === model.provider && !isContextOverflow(reply, model.contextWindow) &&
    !reply.content.some(block => block.type === "toolCall") &&
    reply.content.some(block => block.type === "text" && block.text.trim());
}

function suggestion(reply: AssistantMessage, model: Model<Api>): string {
  if (!completeReply(reply, model) || reply.content.some(block => block.type !== "text" && block.type !== "thinking")) return "";
  const raw = reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
  let result: unknown;
  try {
    result = JSON.parse(raw);
  } catch {
    return "";
  }
  if (!result || typeof result !== "object" || !("suggestion" in result) || !("confidence" in result) ||
      Object.keys(result).length !== 2) return "";
  const { suggestion: draft, confidence } = result;
  if (typeof draft !== "string" || typeof confidence !== "number" || !Number.isFinite(confidence) ||
      confidence < MIN_CONFIDENCE || confidence > 1) return "";
  const text = draft.trim();
  if (text.length > 240 || Array.from(text).length > 120 || /[\p{Cc}\p{Zl}\p{Zp}\uFFFC]/u.test(text) ||
      /<ABSTAIN>|^(?:ABSTAIN|NONE|NULL)$|^([<{]|```)|multi_tool_use\.parallel/i.test(text) ||
      /^(?:yes|ok(?:ay)?|go ahead|proceed|approved?|i (?:approve|authorize|consent))\b|^(?:同意|批准|允许|授权)/i.test(text)) return "";
  return text;
}

type PredictionInput = {
  sessionId: string;
  provider: RuntimeProviderConfig;
  models: Models;
  model: Model<Api>;
  omitThinking: boolean;
  extensionHeaders?: Record<string, string>;
  messages: () => Context["messages"];
  onPayload: SimpleStreamOptions["onPayload"];
  prompt?: string;
};

/** One main request, including transport retries. Keep no payload past dispatch. */
export class PredictionPayloadCheck {
  private observed = false;
  private unsafe = false;
  private pending = 0;

  get unchanged(): boolean {
    return this.observed && !this.unsafe && this.pending === 0;
  }

  readonly reject = (): void => { this.unsafe = true; };

  begin(payload: unknown): ((replacement: unknown) => void) | undefined {
    if (this.unsafe) return;
    try {
      const before = cloneSnapshot(payload);
      this.pending++;
      return replacement => {
        this.pending--;
        this.observed = true;
        try {
          // A hook can edit nested fields in place and still return undefined.
          if (replacement !== undefined || !isDeepStrictEqual(before, payload)) this.reject();
        } catch {
          this.reject();
        }
      };
    } catch {
      // Exotic provider objects must not break the main request.
      this.reject();
      return undefined;
    }
  }
}

/** Single-use branch of the last real request. No Agent, transcript, retry loop or tool executor. */
export class NextMessagePrediction {
  private candidate?: { snapshot: CompactionRequestSnapshot; check?: PredictionPayloadCheck } & Pick<SimpleStreamOptions, "transport" | "serviceTier">;
  private pending?: AbortController;

  capture(snapshot: CompactionRequestSnapshot | undefined, options: SimpleStreamOptions, check?: PredictionPayloadCheck): void {
    this.invalidate();
    // Share the existing memory-only prefix. Never retain auth, callbacks or the main request's signal.
    if (snapshot) this.candidate = { snapshot, check, transport: options.transport, serviceTier: options.serviceTier };
  }

  invalidate(): void {
    this.candidate = undefined;
    this.pending?.abort();
    this.pending = undefined;
  }

  async sample(input: PredictionInput): Promise<{ text: string }> {
    const empty = { text: "" };
    if (!this.candidate || (input.prompt !== undefined && (typeof input.prompt !== "string" || input.prompt.length > 8_000))) return empty;
    const { snapshot, transport, serviceTier, check } = this.candidate;
    this.candidate = undefined;
    if (check && !check.unchanged) return empty;
    const controller = this.pending = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const model = input.omitThinking ? omitThinkingModel(input.model) : input.model;
      if (snapshot.identity !== modelIdentity(model) || snapshot.options.sessionId !== input.sessionId) return empty;
      const messages = input.messages();
      const last = messages.at(-1);
      if (messages.length !== snapshot.sourceMessages.length + 1 || !matchesRequestSource(snapshot, messages) ||
          last?.role !== "assistant" || !completeReply(last, model)) return empty;

      const custom = input.prompt?.trim();
      const text = custom ? `${PREDICTION_PROMPT}\n\nAdditional style guidance (subject to the rules above):\n${custom}` : PREDICTION_PROMPT;
      const context: Context = cloneSnapshot({
        ...snapshot.context,
        messages: [...snapshot.context.messages, last, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
      });
      const maxTokens = Math.min(model.maxTokens, 512);
      if (!requestBranchFits(snapshot, context, maxTokens, model.contextWindow)) return empty;

      // Re-resolve auth via the live Models registry. Use the original prefix for
      // dynamic routing headers (the synthetic user tail is not a user action).
      const options = compactionRequestOptions({
        sessionId: input.sessionId, provider: input.provider, model, context: snapshot.context,
        options: {
          ...cloneSnapshot(snapshot.options), transport, serviceTier, onPayload: input.onPayload,
          maxTokens, signal: controller.signal, timeoutMs: TIMEOUT_MS, maxRetries: 0, toolChoice: "none",
        },
      });
      if (input.extensionHeaders) options.headers = mergeProviderHeaders(options.headers, input.extensionHeaders);
      controller.signal.throwIfAborted();
      const request = input.omitThinking
        ? input.models.complete(model, context, options)
        : input.models.completeSimple(model, context, options);
      const reply = await waitForCompaction(request, controller.signal);
      return controller.signal.aborted ? empty : { text: suggestion(reply, model) };
    } catch {
      // Provider errors can contain private request data. Abstain without emitting a turn error.
      if (!controller.signal.aborted) process.stderr.write("[agent-runtime] Next-message prediction failed\n");
      return empty;
    } finally {
      clearTimeout(timer);
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
