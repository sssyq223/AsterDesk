import { describe, expect, it } from "vitest";
import { assistantErrorKind, assistantErrorNeedsSettings } from "./error-presentation.js";

describe("assistant error presentation", () => {
  it.each([
    ["INTERNAL", "application"], ["AGENT_UNAVAILABLE", "application"],
    ["CONTEXT_COMPACTION_FAILED", "application"], ["CONTEXT_TOO_LARGE", "context"],
    ["MUTATION_RETRY_BUDGET_EXHAUSTED", "tool"], ["TOOL_FAILED", "tool"],
    ["PROVIDER_QUOTA_EXHAUSTED", "billing"], ["PROVIDER_RATE_LIMITED", "rateLimited"],
    ["NETWORK_CONFIGURATION_ERROR", "configuration"], ["NETWORK_ERROR", "network"],
    ["PROVIDER_ENDPOINT_NOT_FOUND", "configuration"], ["MODEL_NOT_CONFIGURED", "model"],
    ["TURN_ABORTED", "cancelled"], ["UNKNOWN_ERROR", "unknown"], ["FUTURE_CODE", "unknown"],
  ])("maps %s without guessing from prose", (code, expected) => {
    expect(assistantErrorKind({ code })).toBe(expected);
  });
  it("uses HTTP overload evidence only for provider errors", () => {
    expect(assistantErrorKind({ code: "PROVIDER_ERROR", details: { providerStatus: 503 } })).toBe("providerBusy");
    expect(assistantErrorKind({ code: "INTERNAL", details: { providerStatus: 503 } })).toBe("application");
  });
  it("offers settings for correctable configuration errors", () => {
    expect(assistantErrorNeedsSettings("NETWORK_CONFIGURATION_ERROR")).toBe(true);
    expect(assistantErrorNeedsSettings("PROVIDER_ENDPOINT_NOT_FOUND")).toBe(true);
    expect(assistantErrorNeedsSettings("INTERNAL")).toBe(false);
  });
});
