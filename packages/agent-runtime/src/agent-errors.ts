/**
 * Provider/model error classification for the agent path.
 *
 * pi-ai folds provider failures into `errorMessage` strings (often
 * "<status>: <body>") and SDK error objects carry the HTTP status under
 * shape-specific fields, so classification probes structured fields first and
 * falls back to message keywords. Used by both the stream (stopReason
 * "error") and the rejected-promise paths.
 */

import { ErrorCodes } from "@asterdesk/shared";

export type ClassifiedAgentError = {
  code: string;
  message: string;
  retriable: boolean;
  /** Safe, low-cardinality diagnostics for logs and the error details panel. */
  details?: Record<string, unknown>;
};

/** Keep envelopes/persisted rows small; provider bodies can be huge. */
const MAX_ERROR_MESSAGE_CHARS = 600;

const NETWORK_PATTERN =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR|fetch failed|socket hang up|network error|connection error|connection refused|dns/i;

const CONTEXT_OVERFLOW_PATTERN =
  /context[ _-]?length|maximum context|context window|prompt is too long|input token count|exceeds the (?:maximum|model)/i;
const TOKEN_LIMIT_PATTERN = /too many tokens|token limit/i;

// Providers do not agree on the status for a temporarily unavailable model.
// Some return 429/529, while OpenAI-compatible gateways commonly return 400
// with this exact capacity message. Keep the wording-based check separate from
// generic 5xx handling so a capacity response always enters the bounded,
// in-place provider retry path instead of becoming a terminal error card.
const MODEL_CAPACITY_PATTERN =
  /(?:at\s+capacity|capacity\s+(?:is\s+)?(?:full|reached)|(?:selected|requested|chosen)\s+model.{0,48}capacity|model.{0,48}(?:at\s+capacity|capacity)|provider.{0,48}capacity|try\s+a\s+different\s+model)/i;

const STREAM_TERMINATION_PATTERN =
  /\bterminated\b|stream ended without finish_reason|premature(?:ly)?\s+(?:closed|ended)|(?:stream|response).*(?:closed|interrupted)/i;

function redactSensitiveErrorText(message: string): string {
  return message
    .replace(
      /(["']?authorization["']?\s*[:=]\s*["']?\s*bearer\s+)[^\s,"'}]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|password)["']?\s*[:=]\s*["']?)[^"',}\s]+/gi,
      "$1[REDACTED]",
    )
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/**
 * Probe the HTTP status across SDK error shapes: `status`/`statusCode`
 * fields (walking the `cause` chain), then a leading "<status>:" or a
 * "(status)" / "status code NNN" marker in the message.
 */
function extractStatus(err: unknown, message: string): number | undefined {
  let current: any = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (isHttpStatus(current.statusCode)) return current.statusCode;
    if (isHttpStatus(current.status)) return current.status;
    current = current.cause;
  }
  const patterns = [
    /^\s*(\d{3})\s*:/,
    /^\s*(\d{3})\b/,
    /\((\d{3})\)/,
    /status(?: code)?[ :]+(\d{3})\b/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) {
      const status = Number(match[1]);
      if (status >= 400 && status < 600) return status;
    }
  }
  return undefined;
}

function hasNetworkCause(err: unknown, message: string): boolean {
  if (NETWORK_PATTERN.test(message)) return true;
  let current: any = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = typeof current.code === "string" ? current.code : "";
    const msg = current instanceof Error ? current.message : "";
    if (NETWORK_PATTERN.test(code) || NETWORK_PATTERN.test(msg)) return true;
    current = current.cause;
  }
  return false;
}

function extractErrorCode(err: unknown): string | number | undefined {
  let current: any = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (typeof current.code === "number") {
      return Number.isSafeInteger(current.code) ? current.code : undefined;
    }
    if (
      typeof current.code === "string" &&
      /^[A-Za-z0-9_.:-]{1,64}$/.test(current.code)
    ) {
      return current.code;
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Coarse transport layer behind a `NETWORK_ERROR`. Deliberately low-cardinality:
 * it answers "which layer failed" — name lookup, TLS handshake, connect, a
 * timeout, a connection that opened and then died, the proxy — without
 * inventing a user-visible error code per cause (and therefore without an i18n
 * string per cause).
 */
export type NetworkFailureCategory =
  | "dns"
  | "tls"
  | "timeout"
  | "refused"
  | "unreachable"
  | "reset"
  | "proxy"
  | "unknown";

export type NetworkFailure = {
  category: NetworkFailureCategory;
  /** errno-style code from the cause chain, e.g. ENOTFOUND or UND_ERR_SOCKET. */
  code?: string;
  /** Node syscall that failed, e.g. getaddrinfo, connect, read. */
  syscall?: string;
  /** Bare hostname only; never a URL, port, path, query or credentials. */
  hostname?: string;
};

/** errno-ish shapes only, so provider/proxy free text can never pass through. */
const SAFE_NETWORK_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_NETWORK_SYSCALL_PATTERN = /^[a-z][a-z_]{0,31}$/;
/**
 * A hostname, not a URL: only letters, digits, dots and inner hyphens may
 * appear, so `user:pass@host`, `host:8080`, `https://host/path?k=v`, IPv6
 * literals and any path/query text can never match.
 */
const SAFE_HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/**
 * A hostname read out of the *message* is untrusted text, so it additionally
 * has to be dotted: a bare API-key-shaped token, or the `user` left over when
 * `getaddrinfo ENOTFOUND user:pass@host` is truncated at the colon, is not a
 * hostname and must not be reported as one.
 */
const SAFE_MESSAGE_HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const NETWORK_CATEGORY_PATTERNS: ReadonlyArray<
  readonly [RegExp, NetworkFailureCategory]
> = [
  // Anchored on the code, not on any occurrence of "proxy" inside it, so a
  // provider body word cannot be read as a proxy layer.
  [/(?:^|_)PROXY(?:_|$)|^EPROXY/i, "proxy"],
  [/^(?:ENOTFOUND|EAI_(?:AGAIN|FAIL|NODATA|NONAME))$|^ERR_DNS_/i, "dns"],
  [
    /(?:^|_)(?:CERT|TLS|SSL)(?:_|$)|^EPROTO$|^UNABLE_TO_|^HPE_|^CERT_|^DEPTH_ZERO_SELF_SIGNED_CERT$|^SELF_SIGNED_CERT_IN_CHAIN$/i,
    "tls",
  ],
  [/^(?:ETIMEDOUT|ESOCKETTIMEDOUT|ETIME)$|TIMEOUT$/i, "timeout"],
  [/^ECONNREFUSED$/i, "refused"],
  [
    /^(?:ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|EADDRNOTAVAIL|ENONET)$/i,
    "unreachable",
  ],
  [
    /^(?:ECONNRESET|ECONNABORTED|EPIPE|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_SOCKET|UND_ERR_CLOSED)$/i,
    "reset",
  ],
];

function networkCategoryForCode(
  code: string,
): NetworkFailureCategory | undefined {
  for (const [pattern, category] of NETWORK_CATEGORY_PATTERNS) {
    if (pattern.test(code)) return category;
  }
  return undefined;
}

/**
 * Pick the errno worth reporting and its category. A code naming the proxy wins
 * wherever it sits in the chain, because that is the layer that actually failed
 * — undici reports the proxy's own socket errno as a deeper cause.
 */
function pickNetworkCode(codes: readonly string[]): {
  code?: string;
  category?: NetworkFailureCategory;
} {
  for (const candidate of codes) {
    if (networkCategoryForCode(candidate) === "proxy") {
      return { code: candidate, category: "proxy" };
    }
  }
  for (const candidate of codes) {
    const category = networkCategoryForCode(candidate);
    if (category !== undefined) return { code: candidate, category };
  }
  return { code: codes.find((candidate) => NETWORK_PATTERN.test(candidate)) };
}

/**
 * Last resort when no errno survived: classify by wording. Order matters —
 * "proxy" outranks the transport wording it usually wraps.
 */
function networkCategoryFromText(text: string): NetworkFailureCategory {
  if (/proxy|tunnel/i.test(text)) return "proxy";
  if (/getaddrinfo|ENOTFOUND|EAI_AGAIN|dns|name resolution/i.test(text)) {
    return "dns";
  }
  if (
    /certificate|self[- ]signed|(?:^|[^a-z])(?:tls|ssl)(?:[^a-z]|$)|EPROTO|handshake/i.test(
      text,
    )
  ) {
    return "tls";
  }
  if (/timed?\s?out|timeout/i.test(text)) return "timeout";
  if (/ECONNREFUSED|connection refused/i.test(text)) return "refused";
  if (/ENETUNREACH|EHOSTUNREACH|no route to host|unreachable/i.test(text)) {
    return "unreachable";
  }
  if (
    /ECONNRESET|ECONNABORTED|EPIPE|socket hang up|premature close|reset by peer|connection (?:was )?(?:closed|lost|reset)/i.test(
      text,
    )
  ) {
    return "reset";
  }
  return "unknown";
}

/** Every field is validated against a strict shape; no raw text is retained. */
function networkDetailFields(network: NetworkFailure): Record<string, unknown> {
  return {
    networkCategory: network.category,
    ...(network.code ? { networkCode: network.code } : {}),
    ...(network.syscall ? { networkSyscall: network.syscall } : {}),
    ...(network.hostname ? { networkHost: network.hostname } : {}),
  };
}

/**
 * Summarize the transport failure behind a network error for the log record and
 * the error details. The cause chain is where node/undici keep the real errno
 * (`fetch failed` alone names nothing), including undici's happy-eyeballs
 * `AggregateError.errors`; pi-ai also flattens causes into `errorMessage`, so a
 * bare "getaddrinfo ENOTFOUND host" string has to yield the same fields.
 */
export function describeNetworkFailure(
  err: unknown,
  message: string,
): NetworkFailure {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let syscall: string | undefined;
  let hostname: string | undefined;

  const visit = (node: unknown, depth: number): void => {
    if (depth > 5 || seen.size > 12) return;
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (
      typeof record.code === "string" &&
      SAFE_NETWORK_CODE_PATTERN.test(record.code)
    ) {
      codes.push(record.code);
    }
    if (
      syscall === undefined &&
      typeof record.syscall === "string" &&
      SAFE_NETWORK_SYSCALL_PATTERN.test(record.syscall)
    ) {
      syscall = record.syscall;
    }
    if (hostname === undefined) {
      for (const key of ["hostname", "host"]) {
        const value = record[key];
        if (typeof value === "string" && SAFE_HOSTNAME_PATTERN.test(value)) {
          hostname = value;
          break;
        }
      }
    }
    visit(record.cause, depth + 1);
    if (Array.isArray(record.errors)) {
      for (const child of record.errors.slice(0, 4)) visit(child, depth + 1);
    }
  };
  visit(err, 0);

  // The message is untrusted provider text, so a candidate must look like an
  // errno (bounded, errno-shaped) before it can be reported; the object chain
  // above is probed first and its codes are kept.
  for (const match of message.matchAll(
    /\b(?:E[A-Z]{3,}|UND_ERR_[A-Z_]+|ERR_[A-Z0-9_]+|HPE_[A-Z_]+)\b/g,
  )) {
    if (codes.length >= 16) break;
    if (SAFE_NETWORK_CODE_PATTERN.test(match[0])) codes.push(match[0]);
  }
  if (hostname === undefined) {
    const dnsHost = message.match(
      /(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)\s+([A-Za-z0-9][A-Za-z0-9.-]{0,252})/,
    );
    if (dnsHost && SAFE_MESSAGE_HOSTNAME_PATTERN.test(dnsHost[1])) {
      hostname = dnsHost[1];
    }
  }

  const picked = pickNetworkCode(codes);
  return {
    category: picked.category ?? networkCategoryFromText(message),
    ...(picked.code ? { code: picked.code } : {}),
    ...(syscall ? { syscall } : {}),
    ...(hostname ? { hostname } : {}),
  };
}

/**
 * Network diagnosis for a caller that still holds the rejected request's Error.
 *
 * `classifyAgentError` normally sees pi-ai's flattened `errorMessage`, so an
 * errno that only lives in `error.cause` is invisible to it and `fetch failed`
 * collapses to `networkCategory: "unknown"` (issue #234). The fetch wrapper in
 * `provider-retry.ts` is the last layer that still sees the original object, so
 * it describes the cause chain there and hands these validated fields to the
 * runtime. The fields come from `describeNetworkFailure`, so a captured cause is
 * exactly as narrow as a classified one: an errno-shaped code, a lowercase
 * syscall, and a bare hostname — never a URL, port, path, query, or credential.
 */
export function networkFailureDiagnostics(
  err: unknown,
  message: string,
): { category: NetworkFailureCategory; fields: Record<string, unknown> } {
  const network = describeNetworkFailure(err, message);
  return { category: network.category, fields: networkDetailFields(network) };
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value < 600;
}

const APP_ERROR_CODES = new Set<string>(Object.values(ErrorCodes));
const TRANSIENT_APP_CODES = new Set(["NETWORK_ERROR", "TIMEOUT", "STREAM_FAILED", "PROVIDER_RATE_LIMITED"]);
const AUTH_PATTERN = /invalid[ _]api[ _]key|api key not valid|unauthorized|authentication|invalid[_ ]token/i;
const QUOTA_PATTERN = /insufficient[_ ]quota|quota.{0,40}(?:exceeded|exhausted)|(?:insufficient|exhausted).{0,24}(?:credit|balance)|(?:credit|balance).{0,24}(?:insufficient|exhausted)|billing[_ ]hard[_ ]limit|payment required/i;
const RATE_WINDOW_PATTERN = /per (?:minute|second)|rate.?limit|retry after|try again in/i;
const MODEL_MISSING_PATTERN = /model[_ ]not[_ ]found|model.{0,20}(?:not found|does not exist|unknown)|unknown model/i;
const LOCAL_EXCEPTION_PATTERN = /cannot (?:read|set) propert(?:y|ies) of (?:undefined|null)|\b\w+ is not (?:defined|a function)\b|maximum call stack size exceeded/i;

/** Token throughput is a rate limit; explicit prompt/context overflow is not. */
function isContextOverflow(message: string): boolean {
  return CONTEXT_OVERFLOW_PATTERN.test(message)
    || (TOKEN_LIMIT_PATTERN.test(message) && !RATE_WINDOW_PATTERN.test(message));
}

/** Keep only validated diagnostics when an already classified error crosses a boundary. */
function classifiedDetails(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  if (isHttpStatus(source.providerStatus)) kept.providerStatus = source.providerStatus;
  for (const key of ["providerCode", "networkCode"]) {
    const code = source[key];
    if (typeof code === "string" && SAFE_NETWORK_CODE_PATTERN.test(code)) kept[key] = code;
  }
  if (typeof source.networkCategory === "string"
    && ["dns", "tls", "timeout", "refused", "unreachable", "reset", "proxy", "unknown"].includes(source.networkCategory)) {
    kept.networkCategory = source.networkCategory;
  }
  if (typeof source.networkSyscall === "string" && SAFE_NETWORK_SYSCALL_PATTERN.test(source.networkSyscall)) {
    kept.networkSyscall = source.networkSyscall;
  }
  if (typeof source.networkHost === "string" && SAFE_HOSTNAME_PATTERN.test(source.networkHost)) {
    kept.networkHost = source.networkHost;
  }
  if (typeof source.networkRoute === "string"
    && ["system-proxy", "direct", "environment-proxy", "http-proxy", "socks5-proxy"].includes(source.networkRoute)) {
    kept.networkRoute = source.networkRoute;
  }
  if (typeof source.retryAttempt === "number" && Number.isSafeInteger(source.retryAttempt) && source.retryAttempt >= 0) {
    kept.retryAttempt = source.retryAttempt;
  }
  return kept;
}

/** Certificate and proxy configuration failures need a change, not a replay. */
export function isPermanentNetworkFailure(code: unknown, message = ""): boolean {
  return (typeof code === "string" && /(?:^|_)CERT(?:_|$)|^DEPTH_ZERO_SELF_SIGNED_CERT$|^SELF_SIGNED_CERT_IN_CHAIN$|^UNABLE_TO_(?:GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE)|^ERR_TLS_CERT_ALTNAME_INVALID$|^ERR_INVALID_URL$|PROXY_AUTH/i.test(code))
    || /certificate (?:has expired|expired|verify failed)|self[- ]signed certificate|unable to verify (?:the )?(?:first|leaf) certificate|proxy authentication required/i.test(message);
}

export function classifyAgentError(err: unknown, capturedStatus?: number): ClassifiedAgentError {
  const record = err && typeof err === "object" ? err as Record<string, unknown> : undefined;
  const rawMessage =
    typeof err === "string"
      ? err
      : typeof record?.message === "string"
        ? record.message
        : String(err);
  const safeMessage = redactSensitiveErrorText(rawMessage);
  const message =
    safeMessage.length > MAX_ERROR_MESSAGE_CHARS
      ? `${safeMessage.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
      : safeMessage;
  const explicitStatus = isHttpStatus(capturedStatus) ? capturedStatus : extractStatus(err, "");
  const responseStatus = explicitStatus ?? extractStatus(err, rawMessage);
  const status = responseStatus !== undefined && responseStatus >= 400 ? responseStatus : undefined;
  const providerCode = extractErrorCode(err);
  const details: Record<string, unknown> = {
    ...(responseStatus !== undefined ? { providerStatus: responseStatus } : {}),
    ...(providerCode !== undefined ? { providerCode } : {}),
  };
  const result = (
    code: string,
    retriable: boolean,
    extra?: Record<string, unknown>,
  ): ClassifiedAgentError => {
    const merged = { ...details, ...extra };
    // `extractErrorCode` walks the cause chain, so a network failure usually
    // repeats its own transport errno as `providerCode`. Keep the
    // network-namespaced key and drop the duplicate instead of logging one
    // string twice.
    if (
      merged.networkCode !== undefined &&
      merged.networkCode === merged.providerCode
    ) {
      delete merged.providerCode;
    }
    return {
      code,
      message,
      retriable,
      ...(Object.keys(merged).length > 0 ? { details: merged } : {}),
    };
  };

  // A real cancellation signal is authoritative; provider prose mentioning
  // an upstream abort is not evidence that the user stopped this turn.
  if (record?.name === "AbortError" || (!status && /^(?:AbortError:\s*)?(?:(?:the|this) operation was aborted\.?|request aborted\.?|turn aborted(?: while compacting context)?)$/i.test(rawMessage.trim()))) {
    return result("TURN_ABORTED", false);
  }
  if ((explicitStatus === undefined || explicitStatus < 400)
    && typeof record?.code === "string" && APP_ERROR_CODES.has(record.code)) {
    delete details.providerStatus;
    delete details.providerCode;
    return result(record.code, typeof record.retriable === "boolean"
      ? record.retriable : TRANSIENT_APP_CODES.has(record.code), classifiedDetails(record.details));
  }
  if (!status && /CONTEXT_COMPACTION_FAILED/i.test(rawMessage)) {
    return result("CONTEXT_COMPACTION_FAILED", false);
  }
  if (explicitStatus === undefined && (LOCAL_EXCEPTION_PATTERN.test(rawMessage)
    || ["ReferenceError", "SyntaxError", "RangeError"].includes(String(record?.name))
    || /^(?:EACCES|EPERM|ENOENT|ENOSPC|EROFS)$/.test(String(providerCode)))) {
    delete details.providerStatus;
    return result("INTERNAL", false);
  }
  const modelAtCapacity = MODEL_CAPACITY_PATTERN.test(rawMessage);
  const quotaText = `${providerCode ?? ""} ${rawMessage}`;
  const quotaExhausted = QUOTA_PATTERN.test(quotaText)
    && (!RATE_WINDOW_PATTERN.test(quotaText) || /insufficient[_ ]quota|billing|payment|balance|credit/i.test(quotaText));
  // HTTP evidence outranks transport keywords in an error response body.
  if (status !== undefined) {
    if (status === 401 || status === 403) return result("PROVIDER_UNAUTHORIZED", false);
    if (status === 407) return result("NETWORK_CONFIGURATION_ERROR", false);
    if (status === 408) return result("TIMEOUT", true);
    if (status === 402 || quotaExhausted) return result("PROVIDER_QUOTA_EXHAUSTED", false);
    if (status === 413) return result(isContextOverflow(rawMessage) ? "CONTEXT_TOO_LARGE" : "PAYLOAD_TOO_LARGE", false);
    if (status === 404) return result(MODEL_MISSING_PATTERN.test(`${providerCode ?? ""} ${rawMessage}`) ? "MODEL_NOT_CONFIGURED" : "PROVIDER_ENDPOINT_NOT_FOUND", false);
    if (status === 429) {
      if (AUTH_PATTERN.test(rawMessage)) return result("PROVIDER_UNAUTHORIZED", false);
      if (isContextOverflow(rawMessage)) return result("CONTEXT_TOO_LARGE", false);
      return result("PROVIDER_RATE_LIMITED", true);
    }
    if (status >= 500) return result("PROVIDER_ERROR", [500, 502, 503, 504, 520, 521, 522, 523, 524, 529].includes(status));
    if (status === 400 || status === 422) {
      if (isContextOverflow(rawMessage)) return result("CONTEXT_TOO_LARGE", false);
      if (MODEL_MISSING_PATTERN.test(`${providerCode ?? ""} ${rawMessage}`)) return result("MODEL_NOT_CONFIGURED", false);
      if (modelAtCapacity) return result("PROVIDER_RATE_LIMITED", true);
      return result("PROVIDER_REQUEST_INVALID", false);
    }
    if (status === 409) return result("PROVIDER_ERROR", true);
    return result("PROVIDER_REQUEST_INVALID", false);
  }

  const network = describeNetworkFailure(err, rawMessage);
  if (isPermanentNetworkFailure(network.code ?? providerCode, rawMessage)) {
    return result("NETWORK_CONFIGURATION_ERROR", false, networkDetailFields(network));
  }
  if (network.category === "timeout") {
    return result("TIMEOUT", true, networkDetailFields(network));
  }
  if (hasNetworkCause(err, rawMessage) || network.category !== "unknown") {
    return result("NETWORK_ERROR", true, networkDetailFields(network));
  }
  if (record?.name === "TypeError") {
    return result("INTERNAL", false);
  }
  if (quotaExhausted) return result("PROVIDER_QUOTA_EXHAUSTED", false);
  if (AUTH_PATTERN.test(rawMessage)) {
    return result("PROVIDER_UNAUTHORIZED", false);
  }
  if (modelAtCapacity) return result("PROVIDER_RATE_LIMITED", true);
  if (isContextOverflow(rawMessage)) {
    return result("CONTEXT_TOO_LARGE", false);
  }
  if (/rate.?limit|too many requests|overloaded/i.test(rawMessage)
    || (TOKEN_LIMIT_PATTERN.test(rawMessage) && RATE_WINDOW_PATTERN.test(rawMessage))) {
    return result("PROVIDER_RATE_LIMITED", true);
  }
  if (MODEL_MISSING_PATTERN.test(rawMessage)) {
    return result("MODEL_NOT_CONFIGURED", false);
  }
  if (/timeout|timed out/i.test(rawMessage)) {
    return result("TIMEOUT", true);
  }
  // pi-ai reports these wire failures as ordinary Error strings, even after HTTP 200.
  const wireError = rawMessage.trim();
  if (wireError === "Error reading response: malformed server-sent event JSON." ||
      wireError === "OpenAI Responses stream ended before a terminal response event" ||
      wireError === "OpenAI Responses stream ended without a stop reason" ||
      wireError === "Codex stream ended without a stop reason" ||
      wireError.startsWith("OpenAI Responses stream completed with an unfinished tool call: ")) {
    return result("STREAM_FAILED", true);
  }
  if (STREAM_TERMINATION_PATTERN.test(rawMessage) || /stream (?:failed|error)|upstream aborted/i.test(rawMessage)) {
    return result("STREAM_FAILED", true);
  }
  return result("UNKNOWN_ERROR", false);
}
