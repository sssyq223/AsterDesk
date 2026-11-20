import { describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { assistantErrorKind } from "@asterdesk/shared";
import { buildProviderModel, createProviderModels } from "./provider-binding.js";
import { captureProviderResponse, classifyProviderError, createProviderRetryStream } from "./provider-retry.js";
import { withProviderFetchFailure, type ProviderFetchFailure } from "./provider-transport-recovery.js";
import { classifyAgentError, type ClassifiedAgentError } from "./agent-errors.js";

const provider = {
  id: "fixture", name: "Fixture", type: "openai_compatible" as const,
  protocol: "openai_compatible" as const, vendorKey: "custom", apiKey: "fixture-only",
  modelId: "fixture-model", baseUrl: "https://fixture.invalid/v1",
  supportsReasoning: false, supportedThinkingLevels: [],
};
const model = buildProviderModel(provider);
const context: Context = { messages: [{ role: "user", content: "Continue", timestamp: 1 }] };

describe("provider adapter error recovery and presentation", () => {
  it.each([
    [400, "Invalid parameter", "PROVIDER_REQUEST_INVALID", "configuration", false],
    [401, "network error", "PROVIDER_UNAUTHORIZED", "configuration", false],
    [402, "Payment required", "PROVIDER_QUOTA_EXHAUSTED", "billing", false],
    [404, "Route not found", "PROVIDER_ENDPOINT_NOT_FOUND", "configuration", false],
    [413, "Image too large", "PAYLOAD_TOO_LARGE", "configuration", false],
    [429, "insufficient_quota", "PROVIDER_QUOTA_EXHAUSTED", "billing", false],
    [429, "Rate limit", "PROVIDER_RATE_LIMITED", "rateLimited", true],
    [429, "Token limit exceeded: allowed 10000 tokens per minute, please retry after 10 seconds", "PROVIDER_RATE_LIMITED", "rateLimited", true],
    [503, "upstream aborted request", "PROVIDER_ERROR", "providerBusy", true],
    [0, "local", "INTERNAL", "application", false],
    [0, "certificate", "NETWORK_CONFIGURATION_ERROR", "configuration", false],
    [0, "dns", "NETWORK_ERROR", "network", true],
    [0, "timeout", "TIMEOUT", "network", true],
  ] as const)("handles %s %s through the real adapter", async (status, body, code, kind, recover) => {
    let capturedStatus: number | undefined;
    let capturedFailure: ProviderFetchFailure | undefined;
    let retries = 0;
    const failures: ClassifiedAgentError[] = [];
    const fetch = vi.fn(async () => {
      if (body === "certificate") throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("certificate expired"), { code: "CERT_HAS_EXPIRED" }),
      });
      if (body === "dns" && retries === 0) throw new TypeError("opaque failure", {
        cause: Object.assign(new Error("lookup failed"), { code: "EAI_AGAIN" }),
      });
      if (body === "timeout" && retries === 0) throw new TypeError("opaque failure", {
        cause: Object.assign(new Error("Socket expired"), { code: "ESOCKETTIMEDOUT" }),
      });
      if (retries === 0) return new Response(JSON.stringify({ error: { message: body } }), {
        status, headers: { "Content-Type": "application/json" },
      });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "Recovered" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const options = {
      fetch: captureProviderResponse(fetch, (response, _bytes, failure) => {
        capturedStatus = response?.status;
        capturedFailure = failure;
      }),
      ...(body === "local" ? { onPayload: () => { throw new TypeError("Cannot read properties of undefined (reading 'length')"); } } : {}),
    };
    const models = createProviderModels(provider, model);
    const stream = createProviderRetryStream(model, context, options,
      (attemptOptions) => models.streamSimple(model, context, attemptOptions), {
        claim: (error) => {
          failures.push(error);
          return error.retriable && retries < 2 ? ++retries : undefined;
        },
        status: () => capturedStatus,
        failure: () => capturedFailure,
        headers: () => undefined,
        sleep: async () => {},
      });
    for await (const _event of stream) { /* Consume the same event stream as the agent loop. */ }
    const result = await stream.result();
    expect(failures[0]).toMatchObject({ code, retriable: recover });
    expect(assistantErrorKind(failures[0])).toBe(kind);
    if (["certificate", "dns", "timeout"].includes(body)) {
      expect(failures[0].details?.networkRoute).toBeTypeOf("string");
      expect(classifyAgentError(failures[0]).details?.networkRoute)
        .toBe(failures[0].details?.networkRoute);
    }
    expect(fetch).toHaveBeenCalledTimes(body === "local" ? 0 : recover ? 2 : 1);
    expect(result.stopReason).toBe(recover ? "stop" : "error");
    if (!recover) {
      const surfaced = withProviderFetchFailure(classifyProviderError(result.errorMessage, capturedStatus), capturedFailure);
      expect(surfaced).toMatchObject({ code, retriable: false });
      expect(assistantErrorKind(surfaced)).toBe(kind);
    }
  });
});
