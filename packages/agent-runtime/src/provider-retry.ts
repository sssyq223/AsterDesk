import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type FetchFunction,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { PROVIDER_RETRY_MAX_RETRIES } from "@asterdesk/shared";
import { createToolResponseNormalizer, ToolCallIdentity } from "./tool-call-identity.js";
import {
  classifyAgentError,
  type ClassifiedAgentError,
} from "./agent-errors.js";
import {
  describeProviderFetchFailure,
  type ProviderFetchFailure,
  withProviderFetchFailure,
} from "./provider-transport-recovery.js";
/** Maximum number of retries after the first rate-limited request. */
export const PROVIDER_RATE_LIMIT_MAX_RETRIES = PROVIDER_RETRY_MAX_RETRIES;
export const PROVIDER_RATE_LIMIT_INITIAL_DELAY_MS = 5_000;
export const PROVIDER_RATE_LIMIT_JITTER_FACTOR = 0.25;
/** Keep a provider outage bounded even when it sends an unusably long delay. */
export const PROVIDER_RATE_LIMIT_MAX_DELAY_MS = 30_000;
/**
 * Non-rate-limit transient failures wait 1s, 2s, 4s, then 8s. Later retries
 * stay at the capped 8-second wait so the twenty-retry budget remains predictable.
 */
export const PROVIDER_SETUP_RETRY_INITIAL_DELAY_MS = 1_000;
export const PROVIDER_SETUP_MAX_RETRY_DELAY_MS = 8_000;
/**
 * Retries allowed after the first non-rate-limit transient failure. Upstream
 * gateway faults (502/503/504, dropped
 * sockets) routinely need more than one attempt, so they share one bounded
 * logical-turn budget the way rate limits do instead of getting a single retry
 * per phase.
 */
export const PROVIDER_TRANSIENT_MAX_RETRIES = PROVIDER_RETRY_MAX_RETRIES;

export type ProviderRetryPhase = "request" | "stream";

/**
 * Error codes that may claim the shared non-429 transient budget. Codes outside
 * this set stay terminal even when `retriable` is set, because they are
 * repaired by a different recovery path than re-sending the same request.
 */
const TRANSIENT_RETRY_CODES = new Set([
  "NETWORK_ERROR",
  "TIMEOUT",
  "STREAM_FAILED",
  "PROVIDER_ERROR",
]);

/** Whether a classified error may claim the shared non-429 transient budget. */
export function isTransientProviderRetryCode(code: string): boolean {
  return TRANSIENT_RETRY_CODES.has(code);
}

/**
 * Statuses whose response headers can carry a usable retry delay. Gateway 5xx
 * and 408/409 responses often ship `Retry-After`, so keeping their headers lets
 * a transient retry honor server pacing instead of guessing a backoff.
 */
export function carriesRetryDelayHeaders(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status === 429 || status === 408 || status === 409 || status >= 500;
}

/** OpenAI-style SDK clients summarize an unreadable failure as "<status> status code (no body)". */
const OPAQUE_ERROR_BODY_PATTERN = /\(\s*no\s+body\s*\)\s*$/i;

/**
 * A pre-stream 400/422 whose body is empty gives the caller nothing to act on.
 * The classifier marks those statuses terminal precisely because re-sending
 * the same request cannot help — but the request itself was assembled from
 * catalog-derived values (the auto-filled output limit above all) that an
 * OpenAI-compatible gateway is free to reject without a word. Detecting the
 * opaque shape here lets the retry loop attempt one informed repair instead of
 * surfacing a dead end like "400 status code (no body)".
 */
export function isOpaqueBadRequest(error: ClassifiedAgentError): boolean {
  const providerStatus = error.details?.providerStatus;
  return (
    (error.code === "PROVIDER_REQUEST_INVALID" || error.code === "PROVIDER_ERROR") &&
    !error.retriable &&
    (providerStatus === 400 || providerStatus === 422) &&
    OPAQUE_ERROR_BODY_PATTERN.test(error.message)
  );
}

const OUTPUT_LIMIT_FIELDS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
] as const;

/** Drop the auto-derived output-limit fields, leaving the provider's own default in effect. */
export function stripOutputLimitFields(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  for (const field of OUTPUT_LIMIT_FIELDS) delete rest[field];
  return rest;
}

/**
 * Request options for the one repair attempt: the outgoing payload keeps every
 * caller- and catalog-derived field except the output limit, and any caller
 * `onPayload` hook still runs (its result is what gets stripped).
 */
export function withoutDerivedOutputLimit(
  options: SimpleStreamOptions,
): SimpleStreamOptions {
  return {
    ...options,
    onPayload: async (payload, model) => {
      const rewritten = await options.onPayload?.(payload, model);
      return stripOutputLimitFields(rewritten ?? payload);
    },
  };
}

export type ProviderResponseSnapshot = {
  status: number;
  headers: Record<string, string>;
};

export type ProviderRetryController = {
  /** Explicit caller budgets must never be removed by opaque-request repair. */
  preserveOutputLimit?: boolean;
  /** Session-owned execution ids, shared with delegates and retained across compaction. */
  toolCallIdentity?: ToolCallIdentity;
  /** Claim one retry in the shared logical-turn budget. */
  claim: (
    error: ClassifiedAgentError,
    phase: ProviderRetryPhase,
  ) => number | undefined;
  /** Headers captured from the failed HTTP response, if any. */
  headers: () => Readonly<Record<string, string>> | undefined;
  /** Status captured even when the provider body omits the HTTP code. */
  status?: () => number | undefined;
  /** Cause captured for the attempt that just failed, when the fetch rejected. */
  failure?: () => ProviderFetchFailure | undefined;
  onRetry?: (input: {
    error: ClassifiedAgentError;
    phase: ProviderRetryPhase;
    attempt: number;
    delayMs: number;
  }) => void;
  /** Override the automatic delay for the interactive desktop runtime. */
  retryDelayMs?: number;
  /** Resolves when the user asks to bypass the current retry delay. */
  waitForRetryNow?: () => Promise<void>;
  /** Clears a retry-delay waiter when the delay wins the race. */
  cancelRetryWait?: () => void;
  /** Notifies the runtime that a new provider request is actually starting. */
  onAttemptStart?: () => void;
  /** Test hook; production uses the abortable timer below. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Apply every captured failure status before interpreting provider prose.
 * A generic body must not turn a known 401/400 into a retryable unknown error.
 */
export function classifyProviderError(
  error: unknown,
  providerStatus?: number,
): ClassifiedAgentError {
  return classifyAgentError(error, providerStatus);
}

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name,
  );
  return entry?.[1];
}

function boundedServerDelay(
  value: number,
  maxDelayMs = PROVIDER_RATE_LIMIT_MAX_DELAY_MS,
): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(maxDelayMs, Math.max(0, Math.ceil(value)));
}

/**
 * Read the server's requested delay in OpenCode's order of precedence:
 * provider milliseconds, `Retry-After` seconds, then `Retry-After` HTTP-date.
 * Returns undefined when no usable header is present.
 */
function serverRetryDelayMs(
  headers: Readonly<Record<string, string>> | undefined,
  maxDelayMs: number,
  now: number,
): number | undefined {
  const retryAfterMs = headerValue(headers, "retry-after-ms");
  if (retryAfterMs !== undefined && retryAfterMs.trim() !== "") {
    const parsed = Number.parseFloat(retryAfterMs);
    if (!Number.isNaN(parsed)) return boundedServerDelay(parsed, maxDelayMs);
  }

  const retryAfter = headerValue(headers, "retry-after");
  if (retryAfter !== undefined && retryAfter.trim() !== "") {
    const seconds = Number.parseFloat(retryAfter);
    if (!Number.isNaN(seconds)) {
      return boundedServerDelay(seconds * 1_000, maxDelayMs);
    }
    const dateMs = Date.parse(retryAfter) - now;
    if (!Number.isNaN(dateMs)) {
      return boundedServerDelay(dateMs, maxDelayMs);
    }
  }
  return undefined;
}

/**
 * OpenCode's order of precedence: provider milliseconds, Retry-After seconds,
 * HTTP-date, then exponential backoff with positive jitter. Header values are
 * capped so a bad or stale server response cannot hold a turn indefinitely.
 */
export function providerRateLimitDelayMs(
  attempt: number,
  headers?: Readonly<Record<string, string>>,
  now = Date.now(),
  random = Math.random(),
): number {
  const serverDelay = serverRetryDelayMs(
    headers,
    PROVIDER_RATE_LIMIT_MAX_DELAY_MS,
    now,
  );
  if (serverDelay !== undefined) return serverDelay;

  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = PROVIDER_RATE_LIMIT_INITIAL_DELAY_MS * 2 ** (safeAttempt - 1);
  const jitter = Math.min(1, Math.max(0, random));
  return Math.min(
    PROVIDER_RATE_LIMIT_MAX_DELAY_MS,
    Math.ceil(base + base * PROVIDER_RATE_LIMIT_JITTER_FACTOR * jitter),
  );
}

/**
 * Plain doubling: 1s, 2s, 4s, 8s per attempt. A gateway that states its own
 * `Retry-After` wins outright, so an upstream 502/503 burst clears by waiting
 * as long as the server asked, capped so a bad header cannot hold the turn.
 *
 * `random` is accepted for signature compatibility with the rate-limit delay
 * and is intentionally unused: a predictable schedule is easier to reason about
 * for a single failed request, and the retries are not synchronized across
 * sessions the way a rate-limit burst is.
 */
export function providerSetupRetryDelayMs(
  attempt: number,
  random?: number,
  headers?: Readonly<Record<string, string>>,
  now = Date.now(),
): number {
  void random;
  const serverDelay = serverRetryDelayMs(
    headers,
    PROVIDER_SETUP_MAX_RETRY_DELAY_MS,
    now,
  );
  // A server-stated delay wins outright, including one shorter than the
  // caller's floor: the gateway knows when it will be ready again.
  if (serverDelay !== undefined) return serverDelay;
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = PROVIDER_SETUP_RETRY_INITIAL_DELAY_MS * 2 ** (safeAttempt - 1);
  return Math.min(PROVIDER_SETUP_MAX_RETRY_DELAY_MS, base);
}

function requestAbortedError(): Error {
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

export function delayWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(requestAbortedError());
      return;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
    };
    timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Serialized request body size, without ever inspecting the body: only the byte
 * length is retained, never the content. Request size is the one correlation
 * signal from the reporter of issue #234 that is safe to keep on every attempt.
 */
function requestBodyBytes(body: unknown): number | undefined {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  return undefined;
}

/** Capture HTTP status/headers, including failed 429 responses that pi-ai's
 * onResponse callback intentionally does not expose. The second argument is the
 * outgoing request size, reported even when the request dies before headers, and
 * the third is the transport cause of a rejection — the same two signals the
 * reporter of issue #234 had no way to read. */
export function captureProviderResponse(
  fetchFn: FetchFunction | undefined,
  onResponse: (
    response?: ProviderResponseSnapshot,
    requestBytes?: number,
    failure?: ProviderFetchFailure,
  ) => void,
): FetchFunction {
  const baseFetch = fetchFn ?? globalThis.fetch;
  return async (input, init) => {
    // Clear the previous response before a new fetch. If this request fails
    // before receiving headers, a prior 429 must not classify the new failure.
    onResponse();
    const requestBytes = requestBodyBytes(init?.body);
    try {
      const response = await baseFetch(input, init);
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      onResponse({ status: response.status, headers }, requestBytes);
      return response;
    } catch (error) {
      // Last point that still sees the original Error: pi-ai hands the runtime a
      // flattened `errorMessage`, in which the errno undici keeps in
      // `error.cause` is already gone (issue #234). Describing it here does not
      // change the rejection the provider sees.
      onResponse(
        undefined,
        requestBytes,
        describeProviderFetchFailure(error, input),
      );
      throw error;
    }
  };
}

function normalizeRateLimitMessage(message: AssistantMessage): AssistantMessage {
  const errorMessage = message.errorMessage ?? "";
  if (/^\s*429\b/.test(errorMessage)) return message;
  return {
    ...message,
    errorMessage: `429: ${errorMessage || "provider rate limited"}`,
  };
}

function setupErrorMessage(
  model: Model<Api>,
  error: unknown,
  aborted: boolean,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

type StreamFactory = (
  options: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/**
 * pi-ai returns setup failures as an error event rather than throwing. This
 * adapter consumes only those pre-stream failures, retries them through the
 * shared controller. Started streams retain recovery semantics while tool ids
 * and terminal batches are normalized before pi or persistence observes them.
 */
export function createProviderRetryStream(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  createStream: StreamFactory,
  controller: ProviderRetryController,
): AssistantMessageEventStream {
  const identity = controller.toolCallIdentity ?? new ToolCallIdentity();
  identity.reserve(context.messages);
  const outer = createAssistantMessageEventStream();
  const sleep = controller.sleep ?? delayWithAbort;

  void (async () => {
    // One repair per logical turn: after an opaque 400/422 the next attempt
    // drops the derived output limit. Repairing never consumes the shared
    // transient budget, and a second opaque failure surfaces untouched.
    let limitRepairTried = false;
    let requestAttempt = 0;
    for (;;) {
      if (options.signal?.aborted) throw requestAbortedError();
      if (requestAttempt > 0) controller.onAttemptStart?.();
      requestAttempt += 1;
      const attemptAbort = new AbortController();
      const attemptSignal = combineAbortSignals(options.signal, attemptAbort.signal);
      const prepared = createStream({
        ...(limitRepairTried ? withoutDerivedOutputLimit(options) : options),
        maxRetries: 0,
        signal: attemptSignal,
      });
      const rawInner = prepared instanceof Promise ? await prepared : prepared;
      const inner = withStreamIdleTimeout(
        rawInner,
        model,
        streamIdleTimeoutMs(),
        () => attemptAbort.abort(),
      );
      const toolResponse = createToolResponseNormalizer(identity);
      let sawStart = false;
      let retry:
        | { error: ClassifiedAgentError; attempt: number }
        | undefined;
      let opaqueLimitRejection: ClassifiedAgentError | undefined;

      for await (const event of inner) {
        if (event.type === "start") sawStart = true;
        if (
          !sawStart &&
          event.type === "error" &&
          event.reason === "error"
        ) {
          const errorMessage =
            typeof event.error.errorMessage === "string"
              ? event.error.errorMessage
              : event.error;
          // Fold in the cause the fetch wrapper captured for this attempt: the
          // message pi-ai hands over is already flattened, so without it the
          // retry indicator and the terminal error read `fetch failed` with no
          // errno (issue #234).
          const error = withProviderFetchFailure(
            classifyProviderError(errorMessage, controller.status?.()),
            controller.failure?.(),
          );
          if (!controller.preserveOutputLimit && !limitRepairTried && isOpaqueBadRequest(error)) {
            opaqueLimitRejection = error;
            break;
          }
          const attempt = controller.claim(error, "request");
          if (attempt !== undefined) {
            retry = { error, attempt };
            break;
          }
        }
        const forwardedEvent =
          event.type === "error" &&
          event.reason === "error" &&
          controller.status?.() === 429
            ? { ...event, error: normalizeRateLimitMessage(event.error) }
            : event;
        const normalizedEvent = toolResponse.event(forwardedEvent);
        if (normalizedEvent) outer.push(normalizedEvent);
      }

      if (opaqueLimitRejection) {
        // Drain the ended stream so providers with deferred cleanup do not
        // overlap the repair request, mirroring the retry path below.
        await inner.result();
        if (options.signal?.aborted) throw requestAbortedError();
        limitRepairTried = true;
        continue;
      }

      if (!retry) {
        const result = await inner.result();
        const finalResult =
          result.stopReason === "error" && controller.status?.() === 429
            ? normalizeRateLimitMessage(result)
            : result;
        outer.end(toolResponse.message(finalResult));
        return;
      }

      // The failed event has already ended this inner stream. Awaiting its
      // result keeps providers with deferred cleanup from overlapping retries.
      await inner.result();
      const delayMs =
        controller.retryDelayMs ??
        (retry.error.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              retry.attempt,
              controller.headers(),
            )
          : providerSetupRetryDelayMs(
              retry.attempt,
              undefined,
              controller.headers(),
            ));
      controller.onRetry?.({
        error: retry.error,
        phase: "request",
        attempt: retry.attempt,
        delayMs,
      });
      const manualRetry = controller.waitForRetryNow?.();
      if (manualRetry) {
        const retryNow = await Promise.race([
          sleep(delayMs, options.signal).then(() => false),
          manualRetry.then(() => true),
        ]);
        if (retryNow) continue;
        controller.cancelRetryWait?.();
      } else {
        await sleep(delayMs, options.signal);
      }
    }
  })().catch((error) => {
    const aborted =
      options.signal?.aborted ||
      (error instanceof Error && error.name === "AbortError");
    const message = setupErrorMessage(model, error, Boolean(aborted));
    outer.push({
      type: "error",
      reason: message.stopReason === "aborted" ? "aborted" : "error",
      error: message,
    });
    outer.end(message);
  });

  return outer;
}

/**
 * End a provider stream that has gone silent long enough to be indistinguishable
 * from a dropped connection. Every event resets the watchdog; productive long
 * responses are not capped. The resulting STREAM_FAILED-shaped error enters
 * the existing runtime recovery path instead of leaving DeepSeek turns stuck.
 */
export const STREAM_IDLE_TIMEOUT_DEFAULT_MS = 180_000;
export const STREAM_IDLE_TIMEOUT_FLOOR_MS = PROVIDER_RATE_LIMIT_MAX_DELAY_MS;

function combineAbortSignals(
  outer: AbortSignal | undefined,
  attempt: AbortSignal,
): AbortSignal {
  if (!outer) return attempt;
  const anySignal = (AbortSignal as typeof AbortSignal & {
    any?: (signals: AbortSignal[]) => AbortSignal;
  }).any;
  if (anySignal) return anySignal([outer, attempt]);
  const controller = new AbortController();
  const abort = (signal: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  if (outer.aborted) abort(outer);
  else outer.addEventListener("abort", () => abort(outer), { once: true });
  if (attempt.aborted) abort(attempt);
  else attempt.addEventListener("abort", () => abort(attempt), { once: true });
  return controller.signal;
}

export function streamIdleTimeoutMs(): number {
  const raw = process.env.ASTERDESK_STREAM_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return STREAM_IDLE_TIMEOUT_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return STREAM_IDLE_TIMEOUT_DEFAULT_MS;
  if (value === 0) return 0;
  return Math.max(STREAM_IDLE_TIMEOUT_FLOOR_MS, Math.floor(value));
}

export function withStreamIdleTimeout(
  inner: AssistantMessageEventStream,
  model: Model<Api>,
  timeoutMs: number,
  onStall?: () => void,
): AssistantMessageEventStream {
  if (timeoutMs <= 0) return inner;
  const outer = createAssistantMessageEventStream();
  void (async () => {
    const iterator = inner[Symbol.asyncIterator]();
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`stream stalled: no provider events for ${timeoutMs}ms`)), timeoutMs);
      });
      let step: IteratorResult<AssistantMessageEvent>;
      try {
        step = await Promise.race([iterator.next(), idle]);
      } catch {
        clearTimeout(timer);
        onStall?.();
        void (async () => {
          try { for (;;) { const abandoned = await iterator.next(); if (abandoned.done) return; } }
          catch { /* the provider has already closed the abandoned stream */ }
        })();
        const message = setupErrorMessage(model, new Error(`stream stalled: no provider events for ${timeoutMs}ms`), false);
        outer.push({ type: "error", reason: "error", error: message });
        outer.end(message);
        return;
      }
      clearTimeout(timer);
      if (step.done) {
        outer.end(await inner.result());
        return;
      }
      outer.push(step.value);
      if (step.value.type === "done" || step.value.type === "error") return;
    }
  })().catch((error) => {
    const message = setupErrorMessage(model, error, false);
    outer.push({ type: "error", reason: "error", error: message });
    outer.end(message);
  });
  return outer;
}
