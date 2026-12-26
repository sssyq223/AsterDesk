import type { PluginHostServices, PluginRuntime } from "./plugin-runtime";
import { scopeVersion } from "./plugin-session-access";
import { historyInput, sessionPayload } from "./plugin-session-validation";

type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;
const read = "session.read.history";
const update = "session.update.all";
const remove = "session.delete.all";
export const explicitSessionGrants = new Set([read, update, remove]);

// No message mutation has an ownership-only equivalent. In particular,
// session.read.all is a visible excerpt permission, never a history grant.
const methods = {
  "session.list": ["list", read, "session.read.own"],
  "session.get": ["get", read, "session.read.own"],
  "session.listMessages": ["listMessages", read, "session.read.own"],
  "session.rename": ["rename", update, "session.update.own"],
  "session.delete": ["delete", remove, "session.delete.own"],
  "session.appendMessage": ["appendMessage", update, null],
  "session.replaceMessages": ["replaceMessages", update, null],
  "session.deleteMessage": ["deleteMessage", remove, null],
  "session.truncateFrom": ["truncateFrom", remove, null],
} as const;

export type HistoryMethod = (typeof methods)[keyof typeof methods][0];
export function isSessionHistoryApi(api: string): api is keyof typeof methods {
  return Object.hasOwn(methods, api);
}

function denied() {
  return Object.assign(new Error("Session operation not granted"), { code: "PERMISSION_DENIED" });
}

/** Owned by the runtime, not the child: reloading must not reset a plugin's budget. */
export class PluginSessionHistoryAccess {
  private readonly deletions = new Map<string, number[]>();
  private readonly edits = new Map<string, number[]>();

  private charge(pluginId: string, method: HistoryMethod) {
    const deleting = method === "delete";
    const ledger = deleting ? this.deletions : this.edits;
    const now = Date.now();
    const recent = (ledger.get(pluginId) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= (deleting ? 20 : 60)) {
      throw Object.assign(new Error("Session write rate exceeded"), { code: "RATE_LIMITED" });
    }
    recent.push(now);
    ledger.set(pluginId, recent);
  }

  async invoke(
    loaded: Loaded,
    services: PluginHostServices,
    api: keyof typeof methods,
    raw: unknown,
    current: () => boolean,
    checkSource: (source: unknown) => void,
    errorCode: (error: unknown) => string,
  ): Promise<unknown> {
    const pluginId = loaded.manifest.id;
    const [method, grant, own] = methods[api];
    const globallyGranted = () => current() && loaded.permissions.has(grant) &&
      services.isPluginGloballyActive?.(pluginId) === true;
    let scope: "denied" | "visible" | "own" | "all" = "denied";
    let failure: string | undefined;
    try {
      const revision = scopeVersion(loaded);
      const all = globallyGranted();
      const owned = own !== null && loaded.permissions.has(own);
      const visible = method === "listMessages" && loaded.permissions.has("session.read.all");
      if (!all && !owned && !visible) throw denied();
      scope = all ? "all" : visible ? "visible" : "own";
      const input = sessionPayload(all ? raw : raw ?? {});
      if (!all && visible) {
        const reader = services.visibleSession;
        if (!reader) throw Object.assign(new Error("Visible session unavailable"), { code: "UNSUPPORTED" });
        if (input.sessionId === reader.snapshot()?.sessionId || !owned) {
          return await reader.listMessages(pluginId, input);
        }
        scope = "own";
      }
      if (!all && method === "list" && input.source !== undefined) checkSource(input.source);
      const args = all ? { ...historyInput(method, input), scope: "all" } : input;
      const invoke = services.session?.[method];
      if (!invoke) throw Object.assign(new Error(`host api not available: ${api}`), { code: "UNSUPPORTED" });
      if (all && method !== "rename" && grant !== read) this.charge(pluginId, method);
      // Kept in this process: never accept authorization callbacks from a child.
      const authorize = () => {
        if (scopeVersion(loaded) !== revision || !current() ||
            !(all ? globallyGranted() : own && loaded.permissions.has(own))) throw denied();
      };
      const result = await invoke(pluginId, args, authorize);
      // A grant or project switch during RPC must not release stale history.
      if (all && grant === read) authorize();
      return result;
    } catch (error) {
      const code = errorCode(error);
      failure = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "PLUGIN_API_FAILED";
      throw error;
    } finally {
      services.audit?.({ pluginId, api, scope, ok: failure === undefined,
        ...(failure !== undefined ? { errorCode: failure } : {}), ts: Date.now() });
    }
  }
}
