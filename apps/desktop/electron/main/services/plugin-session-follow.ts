import type { PluginActiveSession } from "@asterdesk/plugin-sdk";
import type { PluginHostServices, PluginRuntime } from "../plugin-runtime";
import { scopeVersion } from "../plugin-session-access";
import { selection } from "./plugin-session-artifacts";

export const activationEvent = "session:activated";
type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;

// A clear must not reveal that another project's selection has changed.
export class SessionFollower {
  private readonly previous = new WeakMap<Loaded, PluginActiveSession>();
  private readonly readers = new WeakMap<Loaded, Map<string, PluginActiveSession>>();

  // Successful reads add recipients without replacing broadcast deduplication state.
  noteRead(plugin: Loaded, payload: PluginActiveSession) {
    let readers = this.readers.get(plugin);
    if (!readers) this.readers.set(plugin, readers = new Map());
    readers.set(JSON.stringify([payload.sessionId, payload.projectPath]), payload);
  }

  private remember(plugin: Loaded, payload: PluginActiveSession | null) {
    if (payload) this.previous.set(plugin, payload);
    else this.previous.delete(plugin);
  }

  async announce(runtime: PluginRuntime, services: PluginHostServices) {
    const visible = services.visibleSession;
    const deps = services.artifacts;
    if (!visible || !deps) return;
    const revision = visible.revision();
    const bound = selection(services);
    const eligible = (plugin: Loaded) => plugin.ready && !plugin.disposing && !!plugin.child &&
      plugin.permissions.has("session.read.all");
    const audience = runtime.listLoaded().filter(eligible)
      .map(plugin => ({ plugin, version: scopeVersion(plugin) }));
    if (!audience.length) return;
    const project = bound && audience.some(({ plugin }) => bound.covers(plugin.manifest.id))
      ? await bound.project() : undefined;
    if (visible.revision() !== revision || (bound && !bound.current())) return;
    for (const { plugin, version } of audience) {
      const id = plugin.manifest.id;
      if (runtime.getLoaded(id) !== plugin || scopeVersion(plugin) !== version || !eligible(plugin)) continue;
      const last = this.previous.get(plugin);
      const payload = bound && project !== undefined && bound.covers(id, project)
        ? visible.describe(bound.target, project) : null;
      const readers = [...(this.readers.get(plugin)?.values() ?? [])];
      const recipients = [...(last ? [last] : []), ...readers];
      if (!payload && !recipients.length) continue;
      const same = (snapshot: PluginActiveSession) => !!payload &&
        snapshot.sessionId === payload.sessionId && snapshot.modelKey === payload.modelKey &&
        snapshot.projectPath === payload.projectPath && snapshot.activeTurn?.turnId === payload.activeTurn?.turnId &&
        snapshot.activeTurn?.startedAt === payload.activeTurn?.startedAt;
      if (last && same(last) && readers.every(same)) continue;
      this.remember(plugin, payload);
      this.readers.delete(plugin);
      try {
        plugin.child?.postMessage({ t: "event", event: activationEvent, args: [payload] });
      } catch {
        services.audit?.({ pluginId: id, api: activationEvent, ok: false, ts: Date.now() });
      }
      // A guest must also be allowed to read the same API directly.
      if (!plugin.permissions.has("ui.view") || !plugin.permissions.has("session.artifacts.read")) continue;
      const panels = deps.panels;
      panels?.broadcast(activationEvent, payload, sender => panels.ownsPanelSender(sender, id));
      const matches = (sender: number, target: PluginActiveSession) =>
        deps.views.matchesSessionSender(sender, id, plugin.runtimeId, target.sessionId, target.projectPath);
      if (recipients.length) deps.views.broadcast(activationEvent, null, sender =>
        recipients.some(snapshot => matches(sender, snapshot)) && (!payload || !matches(sender, payload)));
      if (payload) deps.views.broadcast(activationEvent, payload, sender => matches(sender, payload));
    }
  }
}
