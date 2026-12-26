import { isActiveInProject, type ActivationScope } from "@asterdesk/shared";
import type { PluginAutoTitleContext } from "@asterdesk/plugin-sdk";
import type { HostProcess } from "../host-process";
import type { PluginRuntime } from "../plugin-runtime";
import type { SessionWriteCoordination } from "./plugin-session-writes";
import type { autoTitleInput } from "../plugin-session-validation";

type Scopes = ReadonlyMap<string, ActivationScope>;
type Input = ReturnType<typeof autoTitleInput>;
type Dependencies = SessionWriteCoordination & {
  getHost: () => HostProcess | null;
  scopes: Scopes;
  notify: (event: { reason: string; sessionId: string; pluginId: string }) => void;
};

function covers(scopes: Scopes, pluginId: string, projectPath: string | null) {
  const scope = scopes.get(pluginId);
  return !!scope && !projectPath?.startsWith("remote-project:") &&
    (scope.mode === "global" || scope.mode === "projects") && isActiveInProject({ enabled: true, scope }, projectPath);
}

export function hasTitlePlugin(plugins: Pick<PluginRuntime, "listLoaded">, scopes: Scopes, path: string | null) {
  return plugins.listLoaded().some(p => p.ready && !p.disposing && p.child &&
    p.permissions.has("session.autoTitle") && covers(scopes, p.manifest.id, path));
}

function fail(code: string): never {
  throw Object.assign(new Error("Session auto-title unavailable"), { code });
}

/** The caller supplies an ID, never a trusted path. Host-core checks the binding again in the read/CAS. */
export function createPluginAutoTitle(deps: Dependencies) {
  return async (pluginId: string, input: Input, authorize: () => void) => {
    const { sessionId } = input;
    const write = input.title !== undefined;
    const unavailable = write ? { updated: false } : null;
    const host = deps.getHost();
    if (!host) fail("UNSUPPORTED");
    const check = () => {
      authorize();
      if (host !== deps.getHost()) fail("CONFLICT");
      if (deps.busy(sessionId)) fail("TURN_RUNNING");
    };
    check();
    const release = await deps.acquire(sessionId);
    try {
      check();
      await deps.outbox.assertRecoveryReady();
      if (deps.outbox.size(sessionId)) await deps.outbox.flush(deps.getHost);
      check();
      if (deps.outbox.size(sessionId)) fail("CONFLICT");
      const { session } = await host.call<{ session?: { id: string; projectPath?: string | null } | null }>(
        "session.get", { id: sessionId, summaryOnly: true },
      );
      check();
      if (session?.id !== sessionId) return unavailable;
      const projectPath = session.projectPath ?? null;
      if (!covers(deps.scopes, pluginId, projectPath)) return unavailable;
      if (write) {
        const reason = "plugin.session.setAutoTitle";
        const result = await host.call<{ updated: boolean }>(reason, { ...input, projectPath, pluginId });
        if (result.updated === true) deps.notify({ reason, pluginId, sessionId });
        return { updated: result.updated === true };
      }
      const context = await host.call<PluginAutoTitleContext | null>("plugin.session.autoTitleContext", {
        sessionId, projectPath, pluginId,
      });
      check();
      if (!context || context.sessionId !== sessionId || !covers(deps.scopes, pluginId, projectPath)) return null;
      const { expectedTitle, userPrompt, assistantReply, modelKey } = context;
      return { sessionId, expectedTitle, userPrompt,
        ...(assistantReply ? { assistantReply } : {}), ...(modelKey ? { modelKey } : {}) };
    } finally {
      release();
    }
  };
}
