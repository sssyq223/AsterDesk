import type { PluginActiveSession, PluginSessionMessageResult } from "@asterdesk/plugin-sdk";
import type { PluginViewScope, UiMessage } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";

export type VisibleSession = ReturnType<typeof createVisibleSession>;

type Session = {
  id: string;
  projectPath?: string | null;
  source?: string;
  remote?: boolean;
  providerId?: string;
  modelId?: string;
  messages?: UiMessage[];
};

function denied() {
  return Object.assign(new Error("Conversation is not visible to this plugin"), { code: "PERMISSION_DENIED" });
}

function invalid() {
  return Object.assign(new Error("Invalid visible conversation request"), { code: "INVALID_PARAMS" });
}

/** Object identity invalidates pending reads even when switching A -> B -> A. */
export function createVisibleSession(
  getHost: () => Pick<HostProcess, "call"> | null,
  allowed: (pluginId: string, projectPath: string | null) => boolean,
) {
  let current: PluginActiveSession | null = null;

  async function read(pluginId: string, target: PluginActiveSession, withText: boolean) {
    const host = getHost();
    if (!host) return null;
    const { session } = await host.call<{ session?: Session | null }>("session.get", {
      id: target.sessionId,
      ...(withText ? { messageLimit: 32, contentLimit: 400 } : { summaryOnly: true }),
    });
    if (getHost() !== host || current !== target || session?.id !== target.sessionId ||
        !allowed(pluginId, session.projectPath ?? null)) return null;
    return session;
  }

  // Capture the originating host and project only after a visible, authorized
  // read. Later checks may run off-screen, but can only request that summary.
  async function bindSuggestion(pluginId: string, target: PluginActiveSession) {
    const host = getHost();
    if (!host || current !== target) return null;
    const original = await read(pluginId, target, false);
    if (!original || current !== target || getHost() !== host) return null;
    const project = original.projectPath ?? null;
    return async () => {
      if (getHost() !== host) return false;
      const { session } = await host.call<{ session?: Session | null }>("session.get", {
        id: target.sessionId, summaryOnly: true,
      });
      return getHost() === host && session?.id === target.sessionId &&
        (session.projectPath ?? null) === project && allowed(pluginId, project);
    };
  }

  return {
    bindSuggestion,
    snapshot: () => current,
    set(input: unknown) {
      current = null;
      if (input === null) return;
      if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
      const { sessionId, modelKey } = input as Record<string, unknown>;
      if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128 ||
          (modelKey !== undefined && (typeof modelKey !== "string" || modelKey.length > 512))) throw invalid();
      current = { sessionId: sessionId.trim(), ...(typeof modelKey === "string" && modelKey ? { modelKey } : {}) };
    },
    // Internal metadata check for a turn bound by the main-window relay. Never
    // return a hidden session, messages or the project path to a plugin.
    async allowsPrediction(target: PluginActiveSession): Promise<boolean> {
      const host = getHost();
      if (!host) return false;
      const { session } = await host.call<{ session?: Session | null }>("session.get", {
        id: target.sessionId, summaryOnly: true,
      });
      if (getHost() !== host || session?.id !== target.sessionId ||
          !allowed("pi.tab-prediction", session.projectPath ?? null)) return false;
      return !target.modelKey || !session.providerId || !session.modelId ||
        target.modelKey === session.providerId + "/" + session.modelId;
    },
    async getActive(pluginId: string, viewScope?: PluginViewScope) {
      const target = current;
      if (!target) return null;
      const session = await read(pluginId, target, false);
      if (!session || target !== current) return null;
      if (viewScope) {
        const project = session.projectPath?.trim();
        if (session.remote || (session.source ?? "desktop") !== "desktop" || project?.startsWith("remote-project:") ||
            (viewScope === "project" && !project)) return null;
      }
      return target;
    },
    async listMessages(pluginId: string, input: Record<string, unknown>) {
      const target = current;
      if (!target || input.sessionId !== target.sessionId) throw denied();
      const { limit = 6, contentLimit = 400, order = "desc" } = input;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 6 ||
          typeof contentLimit !== "number" || !Number.isSafeInteger(contentLimit) || contentLimit < 1 ||
          (order !== "asc" && order !== "desc") || input.cursor !== undefined) throw invalid();
      if (!await read(pluginId, target, false) || current !== target) throw denied();
      const session = await read(pluginId, target, true);
      if (!session || current !== target) throw denied();
      const items: PluginSessionMessageResult[] = [];
      for (const row of (session.messages ?? []).slice(-32).reverse()) {
        if ((row.role !== "user" && row.role !== "assistant") || row.sessionMessage ||
            (row.status && row.status !== "complete") || typeof row.content !== "string" || !row.content.trim()) continue;
        const content = Array.from(row.content).slice(0, Math.min(400, contentLimit)).join("");
        items.push({ id: row.id, role: row.role, content, createdAt: row.createdAt, origin: "native",
          ...(row.displayTruncated || content !== row.content ? { contentTruncated: true } : {}) });
        if (items.length === limit) break;
      }
      return { items: order === "asc" ? items.reverse() : items };
    },
  };
}
