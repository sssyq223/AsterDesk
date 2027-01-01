import { expect, it } from "vitest";
import { ASSISTANT_WAKE_FAILURE_MESSAGES, ASSISTANT_WAKE_FAILURE_REASONS, normalizeAssistantWakeFailure } from "./assistant-wake-failure.js";
const failure = { phase: "tool_followup", request: 2, code: "PROVIDER_RATE_LIMITED", status: 429, message: "private provider body" };
it("canonicalizes summaries and strips private/unrecognized fields", () => {
  expect(normalizeAssistantWakeFailure({ ...failure, reasoning: "private", headers: { authorization: "secret" } }))
    .toEqual({ phase: "tool_followup", request: 2, code: "PROVIDER_RATE_LIMITED", status: 429,
      message: ASSISTANT_WAKE_FAILURE_MESSAGES.PROVIDER_RATE_LIMITED });
});
it.each([undefined, null, [], {}, { ...failure, code: "__proto__" }, { ...failure, code: "constructor" },
  { ...failure, request: 0 }, { ...failure, request: 4 }, { ...failure, request: 1.5 },
  { ...failure, status: 200 }, { ...failure, status: 600 }, { ...failure, status: "400" },
  { ...failure, message: "" }, { ...failure, message: "x".repeat(301) }, { ...failure, message: "unsafe\ntext" },
  { ...failure, phase: "unknown" }, { ...failure, code: "UNKNOWN_CODE" }])("rejects malformed diagnostics: %j", value => {
  expect(normalizeAssistantWakeFailure(value)).toBeUndefined();
});
it("supports each allowlisted category with or without an HTTP status", () => {
  for (const [code, message] of Object.entries(ASSISTANT_WAKE_FAILURE_MESSAGES)) {
    expect(normalizeAssistantWakeFailure({ ...failure, code, status: undefined })).toEqual({
      phase: "tool_followup", request: 2, code, message,
    });
  }
});

const invalid = { ...failure, code: "INVALID_RESPONSE", status: undefined };
it("retains allowlisted validation metadata but never provider text or unknown fields", () => {
  expect(normalizeAssistantWakeFailure({ ...invalid, reason: "decision_json_syntax", stopReason: "stop", endTurn: false, textChars: 17,
    body: "private-body", reasoning: "private-reasoning", parserError: "secret snippet" })).toEqual({
    phase: "tool_followup", request: 2, code: "INVALID_RESPONSE", message: ASSISTANT_WAKE_FAILURE_MESSAGES.INVALID_RESPONSE,
    reason: "decision_json_syntax", stopReason: "stop", endTurn: false, textChars: 17,
  });
});
it("strips validation metadata from unrelated errors or unknown reasons", () => {
  for (const value of [{ ...failure, reason: "decision_json_syntax" }, { ...invalid, reason: "private-body" }, { ...invalid, reason: "__proto__" }]) {
    const normalized = normalizeAssistantWakeFailure({ ...value, stopReason: "stop", endTurn: true, textChars: 10 });
    expect(normalized).not.toHaveProperty("reason");
    expect(normalized).not.toHaveProperty("stopReason");
    expect(normalized).not.toHaveProperty("endTurn");
    expect(normalized).not.toHaveProperty("textChars");
  }
});
it("filters malformed optional metadata without hiding the canonical failure", () => {
  const normalized = normalizeAssistantWakeFailure({ ...invalid, reason: "response_not_final", stopReason: "secret provider prose", endTurn: "false", textChars: -1 });
  expect(normalized).toMatchObject({ code: "INVALID_RESPONSE", reason: "response_not_final" });
  for (const key of ["stopReason", "endTurn", "textChars"]) expect(normalized).not.toHaveProperty(key);
  for (const textChars of [NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, "10"]) {
    expect(normalizeAssistantWakeFailure({ ...invalid, reason: "decision_text_missing", textChars })).not.toHaveProperty("textChars");
  }
  expect(normalizeAssistantWakeFailure({ ...invalid, reason: "decision_text_missing", textChars: 0 })).toHaveProperty("textChars", 0);
});

it("accepts every canonical reason and normalized stop enum without copying prose", () => {
  for (const reason of Object.keys(ASSISTANT_WAKE_FAILURE_REASONS)) {
    for (const stopReason of ["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]) {
      expect(normalizeAssistantWakeFailure({ ...invalid, reason, stopReason, endTurn: false, textChars: 0 }))
        .toEqual({ phase: "tool_followup", request: 2, code: "INVALID_RESPONSE", message: ASSISTANT_WAKE_FAILURE_MESSAGES.INVALID_RESPONSE,
          reason, stopReason, endTurn: false, textChars: 0 });
    }
  }
});
