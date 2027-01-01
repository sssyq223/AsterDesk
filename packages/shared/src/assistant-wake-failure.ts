import type { AssistantWakeFailure, AssistantWakeFailureReason, AssistantWakeStopReason } from "./assistant-tasks.js";

/** Safe public summaries. Never substitute provider prose into these messages. */
export const ASSISTANT_WAKE_FAILURE_MESSAGES = {
  PROVIDER_UNAUTHORIZED: "The provider rejected authentication or access.",
  PROVIDER_RATE_LIMITED: "The provider rate-limited the request.",
  PROVIDER_QUOTA_EXHAUSTED: "The provider reported exhausted quota or billing credit.",
  PROVIDER_REQUEST_INVALID: "The provider rejected the request format or parameters.",
  PROVIDER_REASONING_REPLAY_INVALID: "The provider rejected assistant reasoning replay metadata.",
  PROVIDER_TOOL_RESULTS_INVALID: "The provider rejected tool call/result pairing or identifiers.",
  PROVIDER_TOOLS_INVALID: "The provider rejected tool declarations or argument schemas.",
  PROVIDER_OUTPUT_LIMIT_INVALID: "The provider rejected the output token limit parameter.",
  PROVIDER_ENDPOINT_NOT_FOUND: "The provider endpoint was not found.",
  MODEL_NOT_CONFIGURED: "The provider could not find or use the selected model.",
  CONTEXT_TOO_LARGE: "The provider rejected the context length.",
  PAYLOAD_TOO_LARGE: "The provider rejected the request size.",
  PROVIDER_ERROR: "The provider failed while processing the request.",
  NETWORK_ERROR: "The provider request failed in transport.",
  NETWORK_CONFIGURATION_ERROR: "The provider transport configuration failed.",
  TIMEOUT: "The check exceeded its time limit.",
  TURN_ABORTED: "The check was interrupted; no output was published.",
  INTERNAL: "The check failed before a valid provider result was available.",
  INVALID_RESPONSE: "The provider result was incomplete or violated the decision contract.",
  UNAUTHORIZED_TOOL: "The provider requested a tool, argument or call ID outside the read-only contract.",
  BUDGET_EXHAUSTED: "The check reached its read-only request budget.",
  INPUT_BUDGET: "The check exceeded its authorized input budget.",
} as const;

export const ASSISTANT_WAKE_FAILURE_REASONS = {
  response_error_flag: "The response included an error flag instead of a valid decision.",
  response_deferred: "The response deferred completion instead of returning a final decision.",
  response_identity_mismatch: "The response did not match the selected model, provider or API.",
  response_content_unsupported: "The response included an unsupported content block.",
  response_truncated: "The response reached its output limit before normal completion.",
  response_not_final: "The response did not end as a final decision.",
  response_tool_stop_mismatch: "The tool-call response had an inconsistent stop reason.",
  decision_text_missing: "The final response contained no decision text.",
  decision_json_syntax: "The decision text was not valid standalone JSON.",
  decision_root_invalid: "The decision JSON was not an object.",
  decision_field_missing: "The decision object was missing its text field.",
  decision_extra_fields: "The decision object contained fields other than text.",
  decision_text_type: "The decision text field was neither a string nor null.",
  decision_text_too_long: "The decision text field exceeded 4000 characters.",
} as const satisfies Record<AssistantWakeFailureReason, string>;
const stopReasons: readonly AssistantWakeStopReason[] = ["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"];

/** Rebuild from canonical codes at every persistence/display boundary. */
export function normalizeAssistantWakeFailure(raw: unknown): AssistantWakeFailure | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  if ((value.phase !== "initial_request" && value.phase !== "tool_followup") ||
      typeof value.request !== "number" || !Number.isInteger(value.request) || value.request < 1 || value.request > 3 ||
      typeof value.code !== "string" || !Object.hasOwn(ASSISTANT_WAKE_FAILURE_MESSAGES, value.code) ||
      (value.status !== undefined && (typeof value.status !== "number" || !Number.isInteger(value.status) || value.status < 400 || value.status > 599)) ||
      typeof value.message !== "string" || !value.message.trim() || value.message.length > 300 || /[\u0000-\u001f\u007f]/.test(value.message)) return;
  const detail: Pick<AssistantWakeFailure, "reason" | "stopReason" | "endTurn" | "textChars"> = {};
  if (value.code === "INVALID_RESPONSE" && typeof value.reason === "string" && Object.hasOwn(ASSISTANT_WAKE_FAILURE_REASONS, value.reason)) {
    detail.reason = value.reason as AssistantWakeFailureReason;
    const stopReason = stopReasons.find(reason => reason === value.stopReason);
    if (stopReason) detail.stopReason = stopReason;
    if (typeof value.endTurn === "boolean") detail.endTurn = value.endTurn;
    if (typeof value.textChars === "number" && Number.isSafeInteger(value.textChars) && value.textChars >= 0) detail.textChars = value.textChars;
  }
  return { phase: value.phase, request: value.request, code: value.code,
    ...(typeof value.status === "number" ? { status: value.status } : {}),
    message: ASSISTANT_WAKE_FAILURE_MESSAGES[value.code as keyof typeof ASSISTANT_WAKE_FAILURE_MESSAGES], ...detail };
}
