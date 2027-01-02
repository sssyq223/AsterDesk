import { describe, expect, it } from "vitest";
import {
  classifyAgentError,
  describeNetworkFailure,
} from "./agent-errors.js";

describe("classifyAgentError", () => {
  it.each([
    "Error reading response: malformed server-sent event JSON.",
    "OpenAI Responses stream ended before a terminal response event",
    "OpenAI Responses stream ended without a stop reason",
    "Codex stream ended without a stop reason",
    "OpenAI Responses stream completed with an unfinished tool call: Edit (call_1)",
  ])("recognizes incomplete provider output without overriding HTTP rejection: %s", message => {
    expect(classifyAgentError(message, 200)).toMatchObject({ code: "STREAM_FAILED", retriable: true });
    expect(classifyAgentError(message, 400)).toMatchObject({ code: "PROVIDER_REQUEST_INVALID", retriable: false });
  });

  it.each([
    "429: Token limit exceeded: allowed 10000 tokens per minute, please retry after 10 seconds",
    "429: too many tokens per minute",
    "Token limit exceeded per minute; retry after 10 seconds",
  ])("retries token throughput limits without treating them as context overflow: %s", (message) => {
    expect(classifyAgentError(message)).toMatchObject({ code: "PROVIDER_RATE_LIMITED", retriable: true });
  });

  it("keeps explicit context and billing failures terminal despite retry advice", () => {
    expect(classifyAgentError("429: maximum context length exceeded; retry after reducing the prompt"))
      .toMatchObject({ code: "CONTEXT_TOO_LARGE", retriable: false });
    expect(classifyAgentError("429: insufficient_quota; token limit exceeded per minute"))
      .toMatchObject({ code: "PROVIDER_QUOTA_EXHAUSTED", retriable: false });
  });

  it.each(["ESOCKETTIMEDOUT", "ETIME", "UND_ERR_HEADERS_TIMEOUT"])("recognizes a structured timeout with an opaque message: %s", (code) => {
    const error = new Error("Request failed", { cause: Object.assign(new Error("Socket expired"), { code }) });
    expect(classifyAgentError(error)).toMatchObject({
      code: "TIMEOUT", retriable: true, details: { networkCategory: "timeout", networkCode: code },
    });
  });

  it("preserves only supported transport routes when reclassifying", () => {
    for (const networkRoute of ["system-proxy", "direct", "environment-proxy", "http-proxy", "socks5-proxy"]) {
      const error = { code: "NETWORK_ERROR", message: "fetch failed", retriable: true,
        details: { networkCategory: "reset", networkCode: "ECONNRESET", networkRoute } };
      expect(classifyAgentError(error)).toEqual(error);
    }
    for (const networkRoute of ["https://user:secret@proxy.example.com", "unknown", 1]) {
      expect(classifyAgentError({ code: "NETWORK_ERROR", message: "fetch failed", details: { networkRoute } }).details)
        .toBeUndefined();
    }
  });

  it.each([
    [new TypeError("Cannot read properties of undefined (reading 'length')"), "INTERNAL"],
    ["Cannot read properties of undefined (reading 'length')", "INTERNAL"],
    [{ code: "INVALID_ARGUMENT", message: "Invalid data", retriable: false }, "INVALID_ARGUMENT"],
    [Object.assign(new Error("permission denied, open session.jsonl"), { code: "EACCES" }), "INTERNAL"],
    ["something unexpected", "UNKNOWN_ERROR"],
    [Object.assign(new Error("network error"), { status: 401 }), "PROVIDER_UNAUTHORIZED"],
    [Object.assign(new Error("Payment required"), { status: 402 }), "PROVIDER_QUOTA_EXHAUSTED"],
    [Object.assign(new Error("insufficient_quota: check billing"), { status: 429 }), "PROVIDER_QUOTA_EXHAUSTED"],
    [Object.assign(new Error("Not found: /v1/responses"), { status: 404 }), "PROVIDER_ENDPOINT_NOT_FOUND"],
    [Object.assign(new Error("Image payload too large"), { status: 413 }), "PAYLOAD_TOO_LARGE"],
    [Object.assign(new Error("Unknown option"), { status: 400 }), "PROVIDER_REQUEST_INVALID"],
    [new TypeError("fetch failed", { cause: Object.assign(new Error("certificate expired"), { code: "CERT_HAS_EXPIRED" }) }), "NETWORK_CONFIGURATION_ERROR"],
  ])("keeps permanent or local failures terminal: %s", (input, code) => {
    expect(classifyAgentError(input)).toMatchObject({ code, retriable: false });
  });

  it("does not mistake a provider abort for a user cancellation", () => {
    expect(classifyAgentError(Object.assign(new Error("upstream aborted request"), { status: 503 })))
      .toMatchObject({ code: "PROVIDER_ERROR", retriable: true });
    expect(classifyAgentError("upstream aborted request"))
      .toMatchObject({ code: "STREAM_FAILED", retriable: true });
  });

  it("preserves typed application errors and bounded diagnostics across classification", () => {
    expect(classifyAgentError({ code: "SESSION_GET_FAILED", message: "503 cached in context", retriable: false }))
      .toMatchObject({ code: "SESSION_GET_FAILED", retriable: false });
    for (const input of [
      new TypeError("fetch failed", { cause: Object.assign(new Error("certificate expired"), { code: "CERT_HAS_EXPIRED" }) }),
      Object.assign(new Error("busy"), { status: 503 }),
      new TypeError("Cannot read properties of undefined (reading 'length')"),
    ]) {
      const classified = classifyAgentError(input);
      expect(classifyAgentError(classified)).toEqual(classified);
    }
    const error = classifyAgentError({ code: "INTERNAL", message: "failed", retriable: false,
      details: { providerStatus: 503, networkHost: "user:secret@host", body: "secret", retryAttempt: 20 } });
    expect(error.details).toEqual({ providerStatus: 503, retryAttempt: 20 });
  });

  it("distinguishes a short rate window from depleted account quota", () => {
    expect(classifyAgentError("429: quota exceeded for requests per minute"))
      .toMatchObject({ code: "PROVIDER_RATE_LIMITED", retriable: true });
    expect(classifyAgentError("429: rate_limit_error: insufficient_quota; check billing"))
      .toMatchObject({ code: "PROVIDER_QUOTA_EXHAUSTED", retriable: false });
  });

  it("classifies auth failures from status fields", () => {
    const err = Object.assign(new Error("Incorrect API key provided"), {
      status: 401,
    });
    expect(classifyAgentError(err)).toMatchObject({
      code: "PROVIDER_UNAUTHORIZED",
      retriable: false,
    });
  });

  it("classifies pi-ai '<status>: <body>' errorMessage strings", () => {
    expect(classifyAgentError('429: {"error":{"type":"rate_limit_error"}}'))
      .toMatchObject({ code: "PROVIDER_RATE_LIMITED", retriable: true });
    expect(classifyAgentError('529: {"error":{"type":"overloaded_error"}}'))
      .toMatchObject({ code: "PROVIDER_ERROR", retriable: true });
    expect(classifyAgentError('403 status code (no body)')).toMatchObject({
      code: "PROVIDER_UNAUTHORIZED",
      retriable: false,
    });
  });

  it("treats malformed requests as non-retriable provider errors", () => {
    expect(classifyAgentError('400: {"error":"unknown parameter"}'))
      .toMatchObject({ code: "PROVIDER_REQUEST_INVALID", retriable: false });
  });

  it("retries model-capacity responses even when a gateway labels them 400", () => {
    for (const message of [
      "400: Selected model is at capacity. Please try a different model.",
      "422: model capacity is full",
      "The selected model is unavailable; try a different model",
    ]) {
      expect(classifyAgentError(message)).toMatchObject({
        code: "PROVIDER_RATE_LIMITED",
        retriable: true,
      });
    }
  });

  it("detects context overflow from 400 bodies and bare messages", () => {
    expect(
      classifyAgentError(
        "400: This model's maximum context length is 128000 tokens",
      ),
    ).toMatchObject({ code: "CONTEXT_TOO_LARGE", retriable: false });
    expect(classifyAgentError("prompt is too long: 210000 tokens"))
      .toMatchObject({ code: "CONTEXT_TOO_LARGE" });
  });

  it("keeps context checkpoint failures distinct from provider failures", () => {
    expect(
      classifyAgentError(
        "CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request",
      ),
    ).toMatchObject({
      code: "CONTEXT_COMPACTION_FAILED",
      retriable: false,
    });
  });

  it("classifies network failures via the cause chain", () => {
    const err = new Error("fetch failed");
    (err as any).cause = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    expect(classifyAgentError(err)).toMatchObject({
      code: "NETWORK_ERROR",
      retriable: true,
      details: { networkCategory: "refused", networkCode: "ECONNREFUSED" },
    });
    expect(classifyAgentError("getaddrinfo ENOTFOUND api.example.com"))
      .toMatchObject({
        code: "NETWORK_ERROR",
        details: {
          networkCategory: "dns",
          networkCode: "ENOTFOUND",
          networkHost: "api.example.com",
        },
      });
  });

  it("names the failing layer behind a nested DNS cause", () => {
    const err = new TypeError("fetch failed");
    (err as any).cause = Object.assign(
      new Error("getaddrinfo ENOTFOUND api.example.com"),
      {
        code: "ENOTFOUND",
        syscall: "getaddrinfo",
        hostname: "api.example.com",
      },
    );

    // `providerCode` repeats the same errno, so it is folded into the
    // network-namespaced key instead of being logged twice.
    expect(classifyAgentError(err).details).toEqual({
      networkCategory: "dns",
      networkCode: "ENOTFOUND",
      networkSyscall: "getaddrinfo",
      networkHost: "api.example.com",
    });
  });

  it("reads the errno out of an undici aggregate cause", () => {
    const aggregate = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:443"), {
          code: "ECONNREFUSED",
        }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        }),
      ],
      "all connection attempts failed",
    );
    const err = Object.assign(new TypeError("fetch failed"), {
      cause: aggregate,
    });

    expect(classifyAgentError(err)).toMatchObject({
      code: "NETWORK_ERROR",
      details: { networkCategory: "refused", networkCode: "ECONNREFUSED" },
    });
  });

  it("separates TLS, timeout and dropped-socket causes", () => {
    const tls = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("self signed certificate"), {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
      }),
    });
    const tlsProto = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("write EPROTO"), { code: "EPROTO" }),
    });
    const timeout = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("Connect Timeout Error"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), {
        code: "UND_ERR_SOCKET",
      }),
    });
    const proxy = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("proxy connection failed"), {
        code: "ERR_PROXY_CONNECTION_FAILED",
      }),
    });

    expect(classifyAgentError(tls).details).toMatchObject({
      networkCategory: "tls",
      networkCode: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    expect(classifyAgentError(tlsProto).details).toMatchObject({
      networkCategory: "tls",
      networkCode: "EPROTO",
    });
    expect(classifyAgentError(timeout).details).toMatchObject({
      networkCategory: "timeout",
      networkCode: "UND_ERR_CONNECT_TIMEOUT",
    });
    expect(classifyAgentError(reset).details).toMatchObject({
      networkCategory: "reset",
      networkCode: "UND_ERR_SOCKET",
    });
    expect(classifyAgentError(proxy).details).toMatchObject({
      networkCategory: "proxy",
      networkCode: "ERR_PROXY_CONNECTION_FAILED",
    });
  });

  it("says the layer is unknown rather than guessing when no cause survives", () => {
    // The reporter's shape: a bare `fetch failed` with no cause chain kept.
    expect(classifyAgentError(new TypeError("fetch failed"))).toMatchObject({
      code: "NETWORK_ERROR",
      retriable: true,
      details: { networkCategory: "unknown" },
    });
  });

  it("never leaks credentials through network diagnostics", () => {
    const err = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(
        new Error(
          "connect ECONNRESET https://api.example.com/v1/chat?api_key=sk-live-secret Authorization: Bearer token-secret",
        ),
        { code: "ECONNRESET", hostname: "user:pass@api.example.com" },
      ),
    });
    const classified = classifyAgentError(err);
    const serialized = JSON.stringify(classified);

    expect(serialized).not.toContain("sk-live-secret");
    expect(serialized).not.toContain("token-secret");
    expect(serialized).not.toContain("user:pass");
    expect(serialized).not.toContain("?api_key");
    // Only the errno survives: no hostname, no port, no URL, no query.
    expect(classified.details).toEqual({
      networkCategory: "reset",
      networkCode: "ECONNRESET",
    });
  });

  it("classifies aborts, timeouts and unknown errors", () => {
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    expect(classifyAgentError(abortErr)).toMatchObject({
      code: "TURN_ABORTED",
      retriable: false,
    });
    expect(classifyAgentError("agent.prompt timeout")).toMatchObject({
      code: "TIMEOUT",
      retriable: true,
    });
    expect(classifyAgentError("something unexpected")).toMatchObject({
      code: "UNKNOWN_ERROR",
      retriable: false,
    });
  });

  it("lets an abort win over a compaction failure it caused", () => {
    const abortErr = new Error(
      "CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request",
    );
    abortErr.name = "AbortError";
    expect(classifyAgentError(abortErr)).toMatchObject({ code: "TURN_ABORTED" });
    expect(classifyAgentError("Turn aborted while compacting context")).toMatchObject({
      code: "TURN_ABORTED",
      retriable: false,
    });
  });

  it("classifies a provider termination as a retryable stream failure", () => {
    expect(classifyAgentError("terminated")).toMatchObject({
      code: "STREAM_FAILED",
      retriable: true,
    });
  });

  it("keeps provider diagnostics bounded to status and safe error codes", () => {
    const classified = classifyAgentError(
      Object.assign(new Error("terminated"), {
        status: 200,
        code: "ERR_STREAM_PREMATURE_CLOSE",
      }),
    );
    expect(classified.details).toEqual({
      providerStatus: 200,
      networkCategory: "reset",
      networkCode: "ERR_STREAM_PREMATURE_CLOSE",
    });

    const unsafe = classifyAgentError(
      Object.assign(new Error("terminated"), {
        code: "Bearer secret-token",
      }),
    );
    expect(unsafe.details).toBeUndefined();
  });

  it("redacts secrets before exposing provider error details", () => {
    const classified = classifyAgentError(
      '401: {"api_key":"sk-secret","Authorization":"Bearer token-secret"}',
    );

    expect(classified.message).not.toContain("sk-secret");
    expect(classified.message).not.toContain("token-secret");
    expect(classified.message).toContain("[REDACTED]");
  });

  it("truncates oversized provider bodies", () => {
    const { message } = classifyAgentError(`500: ${"x".repeat(5000)}`);
    expect(message.length).toBeLessThan(700);
  });

  it("keeps a pseudo errno out of the reported network code", () => {
    // A long errno-shaped run inside a provider body must not become an
    // unbounded detail: the message is untrusted text.
    const flood = `EDNS${"A".repeat(3_000)}`;
    expect(describeNetworkFailure(flood, flood).code).toBeUndefined();
    expect(classifyAgentError(flood).details).not.toHaveProperty("networkCode");

    // A body word that merely contains "proxy" is not a proxy layer either.
    const bodyWord = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("blocked EBLOCKEDBYPROXY"), {
        code: "EBLOCKEDBYPROXY",
      }),
    });
    const details = classifyAgentError(bodyWord).details ?? {};
    expect(details.networkCategory).toBe("unknown");
    expect(details).not.toHaveProperty("networkCode");
  });

  it("reads a proxy failure as a proxy failure wherever the errno sits", () => {
    // undici reports the proxy's own socket errno as the deeper cause; the
    // proxy is still the layer that failed.
    const err = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("proxy connect ECONNREFUSED"), {
        code: "ERR_PROXY_CONNECTION_FAILED",
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
          code: "ECONNREFUSED",
        }),
      }),
    });

    expect(classifyAgentError(err).details).toEqual({
      networkCategory: "proxy",
      networkCode: "ERR_PROXY_CONNECTION_FAILED",
    });
  });

  it("does not turn a credential-shaped message token into a hostname", () => {
    const token = classifyAgentError(
      "getaddrinfo ENOTFOUND sk-live-abcdef012345",
    );
    expect(token.details).toMatchObject({
      networkCategory: "dns",
      networkCode: "ENOTFOUND",
    });
    expect(token.details).not.toHaveProperty("networkHost");

    // Truncating `user:pass@host` at the colon must not report `user` as the
    // host either.
    expect(
      classifyAgentError(
        "getaddrinfo ENOTFOUND user:pass@api.example.com?api_key=sk-1",
      ).details,
    ).not.toHaveProperty("networkHost");
  });
});
