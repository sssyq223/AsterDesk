/** Host-owned identity lookup. Never accept assistant flags from tool arguments. */
export type AssistantSessionResolver = (sessionId: string) => Promise<boolean>;
const maintenance = new Set([
  "session.get", "session.getContext", "session.getMessage", "session.appendMessage", "session.appendCompaction", "session.setCompactionProgress", "session.replaceMessages",
  "memory.settings.get", "memory.assistantProjectPulse", "memory.assistantRecent", "provider.resolveAuth", "plans.pending", "app.health",
  "memory.compactionReconcile", "memory.assistantProfileContext",
]);
const unboundReads = new Set(["app.health", "workspace.get"]);
function denied(message: string): never {
  throw Object.assign(new Error(message), {code:-32000,data:{errorCode:"PERMISSION_DENIED"}});
}

/** Runs before both local handlers and Rust Host forwarding. */
export async function enforceAssistantHostPolicy(
  resolve: AssistantSessionResolver,
  method: string,
  params: Record<string, unknown>,
  source: unknown,
): Promise<void> {
  const sourceId = typeof source === "string" ? source.trim() : "";
  const readsHistory = method === "session.get" || method === "session.getContext" || method === "session.getMessage";
  const targetId = readsHistory && typeof params.id === "string" ? params.id.trim()
    : typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  // Only process-level health/workspace setup can omit provenance. Session reads cannot.
  if (!sourceId && !unboundReads.has(method)) denied("Session-bound Host request required");
  const caller = sourceId || targetId;
  if (!caller) {
    if (method === "app.health" || method === "workspace.get") return;
    denied("Session identity required");
  }
  const assistant = await resolve(caller);
  if (method === "assistant.history.search") {
    if (!assistant || !sourceId || params.sessionId !== sourceId) denied("Assistant history is session scoped");
    return;
  }
  if (targetId && targetId !== caller && await resolve(targetId)) {
    denied("Cannot act as another assistant session");
  }
  if (!assistant) {
    if (method === "tools.execute" && ["AssistantStatus", "AssistantProposeTask", "AssistantReminder", "send_voice"].includes(String(params.toolName))) denied("Assistant identity required");
    return;
  }
  if (targetId && targetId !== caller) denied("Assistant requests must stay in their own session");
  if (typeof params.id === "string" && readsHistory && params.id !== caller) denied("Assistant history is session scoped");
  if (method === "tools.execute") {
    if (targetId !== caller || !["send_voice", "AssistantStatus", "AssistantProposeTask", "AssistantReminder", "plugin_pi_session_orchestrator_SessionTask", "Read", "memory_search", "memory_recall", "memory_get", "memory_save", "memory_update", "memory_list", "memory_forget", "memory_restore"].includes(String(params.toolName))) denied("Assistant tools only");
    return;
  }
  if (!maintenance.has(method)) denied("Assistant management requests only");
  if (method !== "app.health" && targetId !== caller) denied("Assistant request missing its session identity");
}
