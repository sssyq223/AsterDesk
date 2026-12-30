/** Trusted runtime policy, never a model-supplied permission grant. */
export const ASSISTANT_MANAGEMENT_TOOLS = ["send_voice", "AssistantStatus", "AssistantProposeTask", "AssistantReminder", "plugin_pi_session_orchestrator_SessionTask", "memory_search", "memory_recall", "memory_get", "memory_save", "memory_update", "memory_list", "memory_forget", "memory_restore"] as const;
// Runtime-local interaction only: answers never grant execution permission.
const ASSISTANT_INTERACTION_TOOLS = ["asktool"] as const;
// Bounded read-only document inspection (plans/specs/docs) before delegating;
// host permissions, external-path prompts, and sensitive-path denylists still apply.
const ASSISTANT_READONLY_TOOLS = ["Read", "AssistantHistory"] as const;
export function assistantToolAllowed(name: string): boolean {
  return (ASSISTANT_MANAGEMENT_TOOLS as readonly string[]).includes(name)
    || (ASSISTANT_INTERACTION_TOOLS as readonly string[]).includes(name)
    || (ASSISTANT_READONLY_TOOLS as readonly string[]).includes(name);
}
export function restrictAssistantTools<T extends { name: string }>(tools: T[], coordinator: boolean): T[] {
  return tools.filter(tool => coordinator ? assistantToolAllowed(tool.name) : tool.name !== "send_voice");
}

// Visibility only. Registration and host execution still require the allowlist.
export const ASSISTANT_CORE_TOOL_NAMES = new Set<string>([
  "Read",
  "asktool",
  "AssistantStatus",
  "AssistantProposeTask",
  "AssistantReminder",
  "AssistantHistory",
  "memory_get",
  "memory_recall",
  "memory_list",
  "memory_save",
  "plugin_pi_session_orchestrator_SessionTask",
]);
