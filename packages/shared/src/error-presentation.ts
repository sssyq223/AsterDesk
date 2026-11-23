import type { AppError } from "./errors.js";

export type AssistantErrorKind = "network" | "rateLimited" | "providerBusy" | "configuration"
  | "model" | "context" | "tool" | "provider" | "application" | "unknown" | "cancelled" | "billing";

/** Presentation uses stable codes, never keywords in untrusted provider prose. */
export function assistantErrorKind(error: Pick<AppError, "code" | "details">): AssistantErrorKind {
  const { code } = error;
  if (code === "TURN_ABORTED" || code === "TOOL_ABORTED" || code === "PLUGIN_CANCELLED") return "cancelled";
  if (code === "PROVIDER_QUOTA_EXHAUSTED") return "billing";
  if (code === "PROVIDER_RATE_LIMITED" || code === "RATE_LIMITED") return "rateLimited";
  if (["PROVIDER_UNAUTHORIZED", "PROVIDER_SECRET_MISSING", "PROVIDER_REQUEST_INVALID",
    "PROVIDER_ENDPOINT_NOT_FOUND", "INVALID_ARGUMENT", "INVALID_PARAMS", "PAYLOAD_TOO_LARGE",
    "UNAUTHORIZED", "FORBIDDEN", "NETWORK_CONFIGURATION_ERROR"].includes(code)) return "configuration";
  if (code === "MODEL_NOT_CONFIGURED" || code === "MODEL_ALIAS_TOO_LONG") return "model";
  if (code === "CONTEXT_TOO_LARGE") return "context";
  if (code.startsWith("NETWORK_") || code === "TIMEOUT") return "network";
  if (/^(?:TOOL_|EDIT_|PROCESS_|COMMAND_SHELL_|SHELL_|PERMISSION_|WORKSPACE_|PATH_)/.test(code)
    || code === "MUTATION_RETRY_BUDGET_EXHAUSTED") return "tool";
  if (code === "INTERNAL" || code === "CONTEXT_COMPACTION_FAILED" || code === "APP_DEGRADED"
    || /^(?:HOST_|AGENT_|SESSION_|PROTOCOL_|PLAN_|GOAL_|PLUGIN_|SUBAGENT_)/.test(code)) return "application";
  if (code === "PROVIDER_ERROR") {
    const status = error.details && typeof error.details === "object"
      ? (error.details as Record<string, unknown>).providerStatus : undefined;
    return status === 503 || status === 529 ? "providerBusy" : "provider";
  }
  if (code === "STREAM_FAILED" || code === "EMPTY_MODEL_RESPONSE") return "provider";
  return "unknown";
}

export function assistantErrorNeedsSettings(code: string): boolean {
  return ["MODEL_NOT_CONFIGURED", "PROVIDER_SECRET_MISSING", "PROVIDER_UNAUTHORIZED",
    "PROVIDER_REQUEST_INVALID", "PROVIDER_ENDPOINT_NOT_FOUND", "PROVIDER_QUOTA_EXHAUSTED",
    "NETWORK_CONFIGURATION_ERROR"].includes(code);
}
