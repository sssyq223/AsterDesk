// The sidecar runs model-directed code paths; it must not be able to pull
// secrets or mutate configuration through the parent proxy. Tight allowlist
// of host methods the agent loop legitimately needs.
//
// `provider.resolveAuth` is answered by the embedding host itself (never
// forwarded to host-core) and only for a provider row bound to that same
// session, so it cannot reach a credential the session was not launched with.
export const HOST_PROXY_ALLOWED = new Set([
  "assistant.history.search",
  "contextStrategy.open",
  "contextStrategy.begin",
  "contextStrategy.cancel",
  "contextStrategy.close",
  "contextStrategy.read",
  "contextStrategy.validate",
  "contextStrategy.write",
  "contextStrategy.history",
  "tools.execute",
  "tools.exec.begin",
  "tools.exec.end",
  "tools.abort",
  "tools.list",
  // Read-only opt-in status is required before each turn. Settings mutations
  // remain UI-only and must not be exposed through the model sidecar.
  "memory.settings.get",
  "memory.compactionReconcile",
  "memory.assistantProfileContext",
  "memory.assistantProjectPulse",
  "memory.assistantRecent",
  "session.get",
  "session.getContext",
  "session.getMessage",
  "session.appendMessage",
  "session.appendCompaction", "session.setCompactionProgress",
  "session.replaceMessages",
  "workspace.get",
  "plans.enter",
  "plans.submit",
  "plans.pending",
  "plans.abort",
  "project.instructions.resolve",
  "project.instructions.cancel",
  "experts.executeTool",
  "experts.beforeTurnFinish",
  "experts.confirmations.request",
  "plugins.modelContext.read",
  "provider.resolveAuth",
  "network.resolveProxy",
  "provider.resolveSubagentModel",
  "app.health",
  // Trusted extensions (D387): answered by the embedding host, plus the
  // session methods the ExtensionAPI reaches (spec 16 §10.1).
  "extensions.commands.publish",
  "extensions.ui.request",
  "extensions.diagnostics.publish",
  "extensions.model.configure",
  "session.rename",
  "session.create",
  "session.fork",
  "session.queuePush",
  "session.queuePrioritize",
]);
