import { expect, it } from "vitest";
import { assistantWakeFailure } from "./assistant-wake-failure.js";

it.each([
  ["Missing required reasoning_content on assistant message", "PROVIDER_REASONING_REPLAY_INVALID"],
  ["tool_call_id must match a tool_calls response", "PROVIDER_TOOL_RESULTS_INVALID"],
  ["tools: invalid function schema", "PROVIDER_TOOLS_INVALID"],
  ["max_tokens is not supported", "PROVIDER_OUTPUT_LIMIT_INVALID"],
])("retains a safe known field category from a real request rejection: %s", (message, code) => {
  const failure = assistantWakeFailure("provider_failed", 2, Error(`${message}; Authorization: Bearer secret; private-body`), 400);
  expect(failure).toMatchObject({ phase: "tool_followup", request: 2, status: 400, code });
  expect(JSON.stringify(failure)).not.toMatch(/secret|private-body|Authorization/);
});
it("does not infer a malformed-request category from authentication or server failures", () => {
  expect(assistantWakeFailure("provider_failed", 1, "reasoning_content missing", 401).code).toBe("PROVIDER_UNAUTHORIZED");
  expect(assistantWakeFailure("provider_failed", 2, "tool_call_id invalid", 503).code).toBe("PROVIDER_ERROR");
});
