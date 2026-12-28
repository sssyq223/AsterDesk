/** Never infer access to durable user data from a legacy manifest alone. */
export const explicitPluginGrants: ReadonlySet<string> = new Set([
  "session.read.history",
  "session.update.all",
  "session.delete.all",
  "projects.read",
  "session.autoTitle",
  "agent.modelContext",
  "agent.expert",
  "net.anyHost",
  "session.artifacts.read",
  "session.artifacts.preview",
]);
