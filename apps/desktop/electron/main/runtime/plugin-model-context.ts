export type ModelContextInput = {
  sessionId: string; turnId: string; projectId?: string; modelKey?: string;
};
export type ModelContextProvider = {
  pluginId: string;
  eligible: () => boolean;
  read: (input: ModelContextInput, signal: AbortSignal) => Promise<string | undefined>;
};
type Entry = { provider: ModelContextProvider; text?: string; revoked?: boolean };
type Turn = {
  turnId: string; project: string | null; controller: AbortController;
  hasProviders: boolean; context: Promise<Entry[]>;
};
const unavailable = () => ({ contributions: [], hasProviders: true });
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 512 && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);

/** Main owns one immutable set of providers per durable turn. Never refill it. */
export function createPluginModelContext(deps: {
  isDispatchable: (sessionId: string, turnId: string) => boolean;
  projectFor: (sessionId: string) => string | null | undefined;
  inProject: (pluginId: string, project: string | null) => boolean;
  providers: (inScope: (pluginId: string) => boolean) => ModelContextProvider[];
  onFailure?: (pluginId: string) => void;
}) {
  const turns = new Map<string, Turn>();
  const end = (sessionId: string, turnId?: string) => {
    const turn = turns.get(sessionId);
    if (!turn || (turnId !== undefined && turn.turnId !== turnId)) return;
    turn.controller.abort();
    turn.context = Promise.resolve([]);
  };
  const release = (id: string) => { end(id); turns.delete(id); };
  const dispose = () => { for (const id of turns.keys()) release(id); };
  const read = async (params: Record<string, unknown>) => {
    const { sessionId, turnId, modelKey } = params;
    if (!identifier(sessionId) || !identifier(turnId) || sessionId.startsWith("native-pi:") ||
        (modelKey !== undefined && !identifier(modelKey)) ||
        Object.keys(params).some(key => !["sessionId", "turnId", "modelKey"].includes(key))) return unavailable();
    const project = deps.projectFor(sessionId);
    if (project === undefined || !deps.isDispatchable(sessionId, turnId)) return unavailable();
    let turn = turns.get(sessionId);
    if (turn && turn.turnId !== turnId) { end(sessionId); turn = undefined; }
    if (!turn) {
      const providers = deps.providers(id => deps.inProject(id, project)).slice(0, 8);
      const controller = new AbortController();
      turn = { turnId, project, controller, hasProviders: providers.length > 0, context: Promise.resolve([]) };
      const captured = turn;
      turns.set(sessionId, turn);
      const current = () => turns.get(sessionId) === captured && !controller.signal.aborted &&
        deps.isDispatchable(sessionId, turnId) && deps.projectFor(sessionId) === project;
      // Run all hooks together. Even an uncooperative transport cannot delay the model.
      turn.context = Promise.all(providers.map(async provider => {
        const entry: Entry = { provider };
        const scope = () => current() && provider.eligible() && deps.inProject(provider.pluginId, project);
        if (!scope()) return entry;
        const abort = new AbortController();
        const signal = AbortSignal.any([controller.signal, abort.signal]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel: (() => void) | undefined;
        try {
          const value = await Promise.race([
            Promise.resolve().then(() => scope() && !signal.aborted
              ? provider.read({ sessionId, turnId, ...(modelKey !== undefined && { modelKey }) }, signal) : undefined),
            new Promise<undefined>(resolve => {
              cancel = () => resolve(undefined);
              signal.addEventListener("abort", cancel, { once: true });
              timer = setTimeout(() => { resolve(undefined); abort.abort(); }, 250);
            }),
          ]);
          if (scope() && typeof value === "string" && value.trim() && Buffer.byteLength(value, "utf8") <= 4096) entry.text = value;
        } catch {
          // Do not log the plugin's error, which may echo its private context.
          deps.onFailure?.(provider.pluginId);
        } finally {
          clearTimeout(timer);
          if (cancel) signal.removeEventListener("abort", cancel);
        }
        return entry;
      }));
    }
    const captured = turn;
    const entries = await turn.context;
    if (turns.get(sessionId) !== captured || captured.controller.signal.aborted ||
        !deps.isDispatchable(sessionId, turnId)) return unavailable();
    if (deps.projectFor(sessionId) !== captured.project) { end(sessionId, turnId); return unavailable(); }
    const contributions: { pluginId: string; text: string }[] = [];
    for (const entry of entries) {
      if (!entry.provider.eligible() || !deps.inProject(entry.provider.pluginId, captured.project)) entry.revoked = true;
      if (!entry.revoked && entry.text !== undefined) contributions.push({ pluginId: entry.provider.pluginId, text: entry.text });
    }
    return { contributions, hasProviders: captured.hasProviders };
  };
  return { read, end, release, dispose };
}
