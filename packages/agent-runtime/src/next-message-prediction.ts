import { isContextOverflow, type Api, type AssistantMessage, type Context, type Model, type Models, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import { cloneSnapshot } from "./clone-snapshot.js";
import { matchesRequestSource, modelIdentity, requestBranchFits, type CompactionRequestSnapshot } from "./compaction-cache.js";
import { compactionRequestOptions } from "./compaction-request.js";
import { waitForCompaction } from "./context-compaction.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { mergeProviderHeaders } from "./provider-headers.js";
import { omitThinkingModel } from "./thinking-level.js";

const TIMEOUT_MS = 30_000;
const PREDICTION_PROMPT = [
  "This is an app-generated request for a suggested next user message. The user did not write this message.",
  "",
  "Your suggestion will appear in the user's empty message composer. They can accept it, edit it, or ignore it; it will not be sent automatically.",
  "",
  "Predict the single message this user is most likely to type next from the visible conversation. Use the whole conversation to understand their current intent and the latest exchange. Choose the action and specific object that best continue that intent, rather than a generally useful follow-up. Express its core naturally in the user's own language and voice, keeping the requirements needed to retain its meaning. Choose the strongest grounded move even if several continuations are possible; uncertainty about exact wording or incidental details is not a reason to return null. Only return null when the conversation involves personal, emotional, or interpersonal matters. Or when the user has asked the model to quiz them and a prediction would reveal an answer.",
  "",
  "Set suggestion to exactly one natural user message, one line, at most 120 characters, or null. No alternatives or explanation. Do not answer as the assistant, continue the task, reveal private context or call tools. Never invent facts, approvals, consent or permissions. Do not predict consent or continue after an explicit stop.",
  'Return only a JSON object with "suggestion" (string or null) and optionally "confidence" (0 to 1 for the predicted intent, not the exact wording).',
].join("\n");

function completeReply(reply: AssistantMessage, model: Model<Api>): boolean {
  return reply.role === "assistant" && reply.stopReason === "stop" && !reply.errorMessage &&
    !reply.deferred && reply.endTurn !== false && reply.model === model.id && reply.api === model.api &&
    reply.provider === model.provider && !isContextOverflow(reply, model.contextWindow) &&
    !reply.content.some(block => block.type === "toolCall") &&
    reply.content.some(block => block.type === "text" && block.text.trim());
}

type Decision = {
  reason: "accepted" | "abstained" | "filtered_text" | "invalid_json" |
    "invalid_schema" | "incomplete_reply" | "stale_turn" | "turn_unavailable" |
    "no_snapshot" | "invalid_prompt" | "provider_hook" | "model_changed" | "history_changed" |
    "incomplete_turn" | "context_limit" | "timeout" | "cancelled" | "provider_error" | "preparation_error";
  confidence?: number;
  text?: string;
};

// Only correlate native UUIDs. Never log raw input, provider errors or the draft.
function correlationId(value: string): string | null {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value.slice(0, 8) : null;
}

function report(sessionId: string, turnId: string, started: number, decision: Decision, reply?: AssistantMessage): { text: string } {
  const stop = reply?.stopReason;
  const diagnostic = {
    sessionId: correlationId(sessionId), turnId: correlationId(turnId),
    elapsedMs: Math.max(0, Date.now() - started), reason: decision.reason,
    confidence: decision.confidence ?? null,
    stopReason: stop && ["stop", "length", "error", "aborted", "toolUse"].includes(stop) ? stop : null,
  };
  process.stderr.write("[agent-runtime] tab-prediction " + JSON.stringify(diagnostic) + "\n");
  return { text: decision.text ?? "" };
}

function suggestion(reply: AssistantMessage, model: Model<Api>): Decision {
  if (!completeReply(reply, model) || reply.content.some(block => block.type !== "text" && block.type !== "thinking")) return { reason: "incomplete_reply" };
  const raw = reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
  let result: unknown;
  try {
    result = JSON.parse(raw);
  } catch {
    return { reason: "invalid_json" };
  }
  if (!result || typeof result !== "object" || !("suggestion" in result) ||
      (result.suggestion !== null && typeof result.suggestion !== "string") ||
      Object.keys(result).some(key => key !== "suggestion" && key !== "confidence")) return { reason: "invalid_schema" };
  // Confidence is diagnostic only. A missing or malformed score must never veto a draft.
  const score = "confidence" in result ? result.confidence : undefined;
  const confidence = typeof score === "number" && score >= 0 && score <= 1 ? score : undefined;
  const text = result.suggestion?.trim();
  if (!text) return { reason: "abstained", confidence };
  if (text.length > 240 || Array.from(text).length > 120 || /[\p{Cc}\p{Zl}\p{Zp}\uFFFC]/u.test(text) ||
      /<ABSTAIN>|^(?:ABSTAIN|NONE|NULL)$|^([<{]|```)|multi_tool_use\.parallel/i.test(text) ||
      /^(?:yes|ok(?:ay)?|go ahead|proceed|approved?|i (?:approve|authorize|consent))\b|^(?:同意|批准|允许|授权)/i.test(text)) return { reason: "filtered_text", confidence };
  return { reason: "accepted", confidence, text };
}

type PredictionInput = {
  turnId: string;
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

  skip(sessionId: string, turnId: string, reason: "stale_turn" | "turn_unavailable"): { text: string } {
    return report(sessionId, turnId, Date.now(), { reason });
  }

  async sample(input: PredictionInput): Promise<{ text: string }> {
    const started = Date.now();
    const skip = (reason: Decision["reason"]) => report(input.sessionId, input.turnId, started, { reason });
    if (!this.candidate) return skip("no_snapshot");
    if (input.prompt !== undefined && (typeof input.prompt !== "string" || input.prompt.length > 8_000)) return skip("invalid_prompt");
    const { snapshot, transport, serviceTier, check } = this.candidate;
    this.candidate = undefined;
    if (check && !check.unchanged) return skip("provider_hook");
    const controller = this.pending = new AbortController();
    let dispatched = false;
    const timeout = Symbol("prediction timeout");
    const cancelled = () => skip(controller.signal.reason === timeout ? "timeout" : "cancelled");
    const timer = setTimeout(() => controller.abort(timeout), TIMEOUT_MS);
    try {
      const model = input.omitThinking ? omitThinkingModel(input.model) : input.model;
      if (snapshot.identity !== modelIdentity(model) || snapshot.options.sessionId !== input.sessionId) return skip("model_changed");
      const messages = input.messages();
      const last = messages.at(-1);
      if (messages.length !== snapshot.sourceMessages.length + 1 || !matchesRequestSource(snapshot, messages)) return skip("history_changed");
      if (last?.role !== "assistant" || !completeReply(last, model)) return skip("incomplete_turn");

      const custom = input.prompt?.trim();
      const text = custom ? `${PREDICTION_PROMPT}\n\nAdditional style guidance (subject to the rules above):\n${custom}` : PREDICTION_PROMPT;
      const context: Context = cloneSnapshot({
        ...snapshot.context,
        messages: [...snapshot.context.messages, last, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
      });
      const maxTokens = Math.min(model.maxTokens, 512);
      if (!requestBranchFits(snapshot, context, maxTokens, model.contextWindow)) return skip("context_limit");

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
      dispatched = true;
      const request = input.omitThinking
        ? input.models.complete(model, context, options)
        : input.models.completeSimple(model, context, options);
      const reply = await waitForCompaction(request, controller.signal);
      if (controller.signal.aborted) return cancelled();
      return report(input.sessionId, input.turnId, started, suggestion(reply, model), reply);
    } catch {
      if (controller.signal.aborted) return cancelled();
      return skip(dispatched ? "provider_error" : "preparation_error");
    } finally {
      clearTimeout(timer);
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
