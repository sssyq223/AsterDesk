import { resolvePluginLocalizedString } from "@asterdesk/plugin-sdk";
import type { PluginComposerTransformMeta } from "@asterdesk/shared";
import type { PluginRuntime } from "./plugin-runtime";
import { scopeVersion } from "./plugin-session-access";

type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;
type Session = { id: string; projectPath: string | null };
type Dependencies = {
  plugins: Pick<PluginRuntime, "getLoaded" | "runComposerTransform">;
  currentWorkspacePath: () => string | null;
  pluginActiveInProject: (pluginId: string, path: string | null) => boolean;
  selection: () => Session | null;
  transforms: Map<string, AbortController>;
};

function available(plugin: Loaded | undefined): plugin is Loaded {
  return !!plugin?.ready && !plugin.disposing && !!plugin.child && !!plugin.runtimeId &&
    plugin.permissions.has("composer.transform");
}

export function composerTransformMetadata(plugin: Loaded | undefined, locale: string): PluginComposerTransformMeta[] | undefined {
  if (!available(plugin)) return;
  return plugin.manifest.contributes?.composerTransforms?.map(({ id, title, undoTitle }) => ({
    pluginId: plugin.manifest.id, runtimeId: plugin.runtimeId, id,
    title: resolvePluginLocalizedString(title, locale, id),
    ...(undoTitle ? { undoTitle: resolvePluginLocalizedString(undoTitle, locale, id) } : {}),
  }));
}

const fields = new Set(["pluginId", "runtimeId", "sessionId", "id", "text", "modelKey"]);
function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim();
}
function reject(errorCode: string): never {
  throw Object.assign(new Error("Composer transform unavailable"), { errorCode });
}

/** Session and runtime identifiers are routing data, not plugin input. */
export async function runSelectedTransform(deps: Dependencies, input: unknown) {
  const { plugins, currentWorkspacePath, pluginActiveInProject, selection, transforms } = deps;
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !fields.has(key))) {
    reject("INVALID_ARGUMENT");
  }
  const { pluginId, runtimeId, sessionId, id, text, modelKey } = input as Record<string, unknown>;
  if (!bounded(pluginId, 128) || !bounded(runtimeId, 128) || !bounded(sessionId, 128) || !bounded(id, 64) ||
      !bounded(text, 100_000) || (modelKey !== undefined && !bounded(modelKey, 512))) reject("INVALID_ARGUMENT");
  const session = selection();
  const workspace = currentWorkspacePath();
  const plugin = plugins.getLoaded(pluginId);
  if (!session || session.id !== sessionId || workspace?.startsWith("remote-project:") || !available(plugin)) {
    reject("PERMISSION_DENIED");
  }
  const revision = scopeVersion(plugin);
  const allowed = () => session === selection() && workspace === currentWorkspacePath() &&
    plugin === plugins.getLoaded(pluginId) && available(plugin) && plugin.runtimeId === runtimeId &&
    plugin.manifest.id === pluginId && scopeVersion(plugin) === revision &&
    plugin.manifest.contributes?.composerTransforms?.some(transform => transform.id === id) &&
    pluginActiveInProject(pluginId, session.projectPath) && pluginActiveInProject(pluginId, workspace);
  if (!allowed()) reject("PERMISSION_DENIED");
  if (transforms.has(pluginId)) reject("CONFLICT");
  const pending = new AbortController();
  transforms.set(pluginId, pending);
  try {
    const result = await plugins.runComposerTransform({
      pluginId, runtimeId, id, text, ...(modelKey ? { modelKey } : {}),
    }, pending.signal);
    if (pending.signal.aborted || !allowed()) reject("PERMISSION_DENIED");
    if (!bounded(result, 100_000)) reject("PLUGIN_INVALID_RESULT");
    return result;
  } finally {
    if (transforms.get(pluginId) === pending) transforms.delete(pluginId);
  }
}
