import { isAbsolute } from "node:path";
import { isActiveInProject, type ActivationScope } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";
import type { PluginHostServices, PluginPanelBridgeContext, PluginRuntime } from "../plugin-runtime";
import { scopeVersion } from "../plugin-session-access";
import type { PluginPanelHost } from "../plugin-panel-host";
import type { PluginActiveSession } from "@asterdesk/plugin-sdk";
import type { PluginViewHost } from "../plugin-view-host";

export const artifactChannels = ["session.artifacts.list", "session.artifacts.preview", "session.artifacts.reveal", "session.artifacts.saveAs"];
export const artifactEvent = "session:artifactsChanged";
const read = "session.artifacts.read";
const preview = "session.artifacts.preview";
const limits = new Map([["limit", 200], ["recentTurns", 1000], ["beforeRevision", Number.MAX_SAFE_INTEGER]]);

type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;
type Summary = { id: string; projectPath?: string | null; source?: string; remote?: boolean; sideAskParent?: unknown };
export type ArtifactDependencies = {
  getHost: () => Pick<HostProcess, "call"> | null;
  getWorkspacePath: () => string | null;
  scopes: ReadonlyMap<string, ActivationScope>;
  panels?: Pick<PluginPanelHost, "ownsPanelSender" | "broadcast">;
  views: Pick<PluginViewHost, "matchesSessionSender" | "broadcast">;
  chooseCopy: (name: string) => Promise<string | undefined>;
  reveal: (path: string) => void;
};

function fail(code: string): never {
  throw Object.assign(new Error(`Session artifact request rejected: ${code}`), { code });
}

// The main-window composer owns this identity. A second publication of A is
// a different object, even after a quick A -> B -> A switch or renderer reload.
export function selection(services: PluginHostServices) {
  const deps = services.artifacts;
  const host = deps?.getHost();
  const target = services.visibleSession?.snapshot();
  if (!deps || !host || !target || !/^[a-zA-Z0-9_-]+$/.test(target.sessionId)) return null;
  const workspace = deps.getWorkspacePath();
  if (workspace?.startsWith("remote-project:")) return null;
  const sessionId = target.sessionId;
  const current = () => deps.getHost() === host && services.visibleSession?.snapshot() === target &&
    deps.getWorkspacePath() === workspace;
  const covers = (pluginId: string, project?: string | null) => {
    const scope = deps.scopes.get(pluginId);
    return !!scope && (scope.mode === "global" || scope.mode === "projects") &&
      isActiveInProject({ enabled: true, scope }, workspace) &&
      (project === undefined || isActiveInProject({ enabled: true, scope }, project));
  };
  // A cold conversation need not be in the live tool workspace cache.
  const project = async () => {
    const { session } = await host.call<{ session?: Summary | null }>("session.get", { id: sessionId, summaryOnly: true });
    if (session?.id !== sessionId || session.remote || (session.source ?? "desktop") !== "desktop" || session.sideAskParent ||
        (session.projectPath != null && (typeof session.projectPath !== "string" || session.projectPath.startsWith("remote-project:")))) {
      return undefined;
    }
    return session.projectPath ?? null;
  };
  return { deps, host, target, sessionId, current, covers, project };
}

function artifactParams(input: unknown, sessionId: string, list: boolean) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) fail("INVALID_PARAMS");
  const { expectedSessionId, ...params } = input as Record<string, unknown>;
  if (expectedSessionId !== sessionId) fail("STALE_SESSION");
  if (list) {
    for (const [key, value] of Object.entries(params)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > (limits.get(key) ?? 0)) fail("INVALID_PARAMS");
    }
  } else if (Object.keys(params).length !== 1 || typeof params.versionId !== "string" ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(params.versionId)) fail("INVALID_PARAMS");
  return params;
}

export async function invokeArtifact(
  runtime: PluginRuntime, services: PluginHostServices, loaded: Loaded, api: string, input: unknown,
  checkpoint: () => void, view?: PluginPanelBridgeContext,
  onSnapshot?: (snapshot: PluginActiveSession) => void,
) {
  const pluginId = loaded.manifest.id;
  const revision = scopeVersion(loaded);
  const active = api === "session.getActive";
  let ok = false;
  try {
    const authorize = () => {
      checkpoint();
      if (runtime.getLoaded(pluginId) !== loaded || loaded.disposing || !loaded.child || scopeVersion(loaded) !== revision ||
          !loaded.permissions.has(read) || (active && !loaded.permissions.has("session.read.all")) ||
          ((api === "session.artifacts.preview" || api === "session.artifacts.saveAs") && !loaded.permissions.has(preview)) ||
          (view && (!view.senderIsMainFrame || view.senderId === undefined || !loaded.permissions.has("ui.view")))) fail("PERMISSION_DENIED");
    };
    authorize();
    const bound = selection(services);
    if (!bound) {
      if (active) return null;
      fail("STALE_SESSION");
    }
    const { sessionId, deps, host } = bound;
    let project: string | null | undefined;
    const guard = () => {
      authorize();
      if (!bound.current()) fail("STALE_SESSION");
      if (!bound.covers(pluginId, project) || (view &&
          !(active && deps.panels?.ownsPanelSender(view.senderId!, pluginId)) && !deps.views.matchesSessionSender(
        view.senderId, pluginId, loaded.runtimeId, sessionId, project))) fail("PERMISSION_DENIED");
    };
    guard();
    const list = api === "session.artifacts.list";
    const params = active ? {} : artifactParams(input, sessionId, list);
    const verify = async () => {
      guard();
      const path = await bound.project();
      guard();
      if (path === undefined) {
        if (active) return false;
        fail("STALE_SESSION");
      }
      if (project !== undefined && project !== path) fail("STALE_SESSION");
      project = path;
      guard();
      return true;
    };
    if (!await verify()) {
      ok = true;
      return null;
    }
    guard();
    const call = async (method: string, extra?: Record<string, string>) => {
      guard();
      const value = await host.call<Record<string, unknown>>(`sessionArtifacts.${method}`, { ...params, ...extra, sessionId });
      await verify();
      return value;
    };
    let result: unknown;
    if (active) {
      const snapshot = services.visibleSession?.describe(bound.target, project ?? null);
      const valid = await verify();
      if (valid && snapshot) onSnapshot?.(snapshot);
      result = valid ? snapshot ?? null : null;
    } else if (api === "session.artifacts.reveal") {
      const target = await call("target");
      guard();
      if (typeof target.path !== "string" || !isAbsolute(target.path)) return { unavailable: "notFound" };
      deps.reveal(target.path);
      result = { revealed: true };
    } else if (api === "session.artifacts.saveAs") {
      const metadata = await call("name");
      guard();
      if (typeof metadata.name !== "string" || !metadata.name || /[\\/:\0]/.test(metadata.name) ||
          metadata.name === "." || metadata.name === "..") return { unavailable: "notFound" };
      const destination = await deps.chooseCopy(metadata.name);
      await verify();
      // Only the native picker supplies a destination. Host-core verifies the
      // snapshot and exclusively creates the copy; never fall back to overwrite.
      result = destination ? await call("saveCopy", { destination }) : { saved: false };
    } else {
      result = await call(list ? "list" : "preview");
    }
    guard();
    ok = true;
    return result;
  } finally {
    services.audit?.({ pluginId, api, ok, ts: Date.now() });
  }
}

export async function announceArtifactsChanged(runtime: PluginRuntime, services: PluginHostServices, input: unknown) {
  if (!input || typeof input !== "object") return;
  const { sessionId, revision } = input as Record<string, unknown>;
  const bound = selection(services);
  if (!bound || sessionId !== bound.sessionId || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return;
  const eligible = (plugin: Loaded, project?: string | null) => plugin.ready && !plugin.disposing && !!plugin.child &&
    plugin.permissions.has(read) && bound.covers(plugin.manifest.id, project);
  const audience = runtime.listLoaded().filter(p => eligible(p)).map(p => ({ plugin: p, version: scopeVersion(p) }));
  if (!audience.length) return;
  const project = await bound.project();
  if (!bound.current() || project === undefined) return;
  const payload = { sessionId, revision };
  for (const { plugin, version } of audience) {
    const pluginId = plugin.manifest.id;
    if (runtime.getLoaded(pluginId) !== plugin || scopeVersion(plugin) !== version || !eligible(plugin, project)) continue;
    try {
      plugin.child?.postMessage({ t: "event", event: artifactEvent, args: [payload] });
    } catch {
      services.audit?.({ pluginId, api: artifactEvent, ok: false, ts: Date.now() });
    }
    if (plugin.permissions.has("ui.view")) {
      bound.deps.views.broadcast(artifactEvent, payload, sender =>
        bound.deps.views.matchesSessionSender(sender, pluginId, plugin.runtimeId, sessionId, project));
    }
  }
}
