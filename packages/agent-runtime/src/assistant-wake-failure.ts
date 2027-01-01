import { ASSISTANT_WAKE_FAILURE_MESSAGES as messages, type AssistantWakeFailure } from "@asterdesk/shared";
import { classifyAgentError } from "./agent-errors.js";

const localCodes: Record<string, string> = {
  aborted: "TURN_ABORTED", timeout: "TIMEOUT", invalid_response: "INVALID_RESPONSE",
  unauthorized_tool: "UNAUTHORIZED_TOOL", budget_exhausted: "BUDGET_EXHAUSTED", input_budget: "INPUT_BUDGET",
};

/** Persist only canonical categories, never provider prose, payloads or reasoning. */
export function assistantWakeFailure(error: string, request: number, cause?: unknown, capturedStatus?: number): AssistantWakeFailure {
  const classified = classifyAgentError(cause ?? "Provider request failed", capturedStatus);
  let candidate = localCodes[error] ?? classified.code;
  // Identify only documented field names in request rejections. The source text
  // remains transient and never becomes a summary or an inferred protocol fix.
  if (candidate === "PROVIDER_REQUEST_INVALID") {
    const text = typeof cause === "string" ? cause : cause instanceof Error ? cause.message : "";
    if (/\breasoning_(?:content|details|opaque|text)\b/i.test(text)) candidate = "PROVIDER_REASONING_REPLAY_INVALID";
    else if (/\btool_call(?:_id|s)\b/i.test(text)) candidate = "PROVIDER_TOOL_RESULTS_INVALID";
    else if (/\btools\b|\bfunction(?:s| schema)?\b/i.test(text)) candidate = "PROVIDER_TOOLS_INVALID";
    else if (/\bmax_(?:completion_)?tokens\b/i.test(text)) candidate = "PROVIDER_OUTPUT_LIMIT_INVALID";
  }
  const code = Object.hasOwn(messages, candidate) ? candidate : "PROVIDER_ERROR";
  const status = classified.details?.providerStatus;
  return { phase: request > 1 ? "tool_followup" : "initial_request", request: Math.max(1, Math.min(3, request)),
    code, ...(typeof status === "number" && status >= 400 && status <= 599 ? { status } : {}),
    message: messages[code as keyof typeof messages] };
}
