import type { PluginRuntime } from "../plugin-runtime";
import { scopeVersion } from "../plugin-session-access";
import type { ModelContextInput, ModelContextProvider } from "./plugin-model-context";

type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;
/** A captured process and scope generation can never be replaced during a turn. */
export function modelContextProviders(
  loaded: Iterable<Loaded>, getLoaded: (id: string) => Loaded | undefined,
  inScope: (id: string) => boolean,
  invoke: (owner: Loaded, input: ModelContextInput, signal: AbortSignal) => Promise<unknown>,
): ModelContextProvider[] {
  return [...loaded].sort((a, b) => a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0)
    .flatMap(owner => {
      const pluginId = owner.manifest.id, version = scopeVersion(owner);
      const eligible = () => getLoaded(pluginId) === owner && scopeVersion(owner) === version &&
        owner.ready && !owner.disposing && !!owner.child && !owner.hookLifetime.signal.aborted &&
        owner.permissions.has("agent.modelContext") && owner.manifest.contributes?.modelContext === true && inScope(pluginId);
      if (!eligible()) return [];
      return [{ pluginId, eligible, read: async (input: ModelContextInput, signal: AbortSignal) => {
        if (!eligible() || signal.aborted) return undefined;
        const result = await invoke(owner, input, signal);
        if (!eligible() || signal.aborted || !result || typeof result !== "object" || Array.isArray(result)) return undefined;
        const record = result as Record<string, unknown>;
        return Object.keys(record).length === 1 && typeof record.text === "string" &&
          Buffer.byteLength(record.text, "utf8") <= 4096 ? record.text : undefined;
      } }];
    });
}
