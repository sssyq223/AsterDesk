import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  PROTOCOL_VERSION,
  type ActivationScope,
  type HostStatusEvent,
} from "@asterdesk/shared";
import { isGlibcUnsupportedError, GLIBC_UNSUPPORTED_STATUS } from "../linux-glibc";
import {
  DB_SCHEMA_TOO_NEW_STATUS,
  detectRuntimeArch,
  schemaTooNewOf,
} from "../host-boot-diagnostics";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import { syncPluginDisplayLocale } from "../plugin-display-locale";
import { HostRpcTimeoutError, RuntimeSupervisor } from "@asterdesk/host-runtime";

type RestartKind = "host" | "sidecar";
export type RuntimeLifecycleDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  startHost: () => Promise<void>;
  startSidecar: () => Promise<void>;
  drainApprovedPlanExecutions: () => Promise<void>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  plugins: PluginRuntime;
  setCurrentWorkspacePath: (path: string | null) => void;
  rememberPluginScopes: (
    list: Array<{ id?: string; scope?: ActivationScope }>,
  ) => void;
  refreshUserMcp: () => Promise<unknown>;
  isQuitting: () => boolean;
  /**
   * App language the plugin rows resolve their labels in. The host holds it,
   * and a fresh host process starts in English, so it is pushed again whenever
   * a host is (re)started.
   */
  getDisplayLocale: () => string;
};

export function createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar,
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting,
  getDisplayLocale,
}: RuntimeLifecycleDependencies): {
  superviseRestart: (kind: RestartKind) => Promise<void>;
  bootHostStatus: (bootError: unknown) => HostStatusEvent;
  runtimeArch: () => ReturnType<typeof detectRuntimeArch>;
  bootBackends: () => Promise<void>;
} {
  let runtimeArchCache: ReturnType<typeof detectRuntimeArch> | null = null;

  /**
   * Fatal boot refusals a restart can never fix (D380): the schema check comes
   * first because its stderr line is the more specific one.
   */
  const fatalStatusFor = (kind: RestartKind, error: unknown): HostStatusEvent | null => {
    const schema = schemaTooNewOf(error);
    if (schema) {
      logger.app("runtime", "error", "local data schema is newer than this build", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: schema,
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: DB_SCHEMA_TOO_NEW_STATUS,
        schema,
      };
    }
    if (isGlibcUnsupportedError(error)) {
      logger.app("runtime", "error", "linux glibc is below the packaged host floor", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: GLIBC_UNSUPPORTED_STATUS,
      };
    }
    return null;
  };

  // The restart policy itself (backoff, window budget, single flight) is the
  // shared supervisor; everything renderer- or plugin-facing stays here.
  const supervisor = new RuntimeSupervisor({
    start: {
      host: async () => {
        await startHost();
        const sidecar = runtimeState.sidecar;
        const host = runtimeState.host;
        if (sidecar && host) sidecar.setHost(host);
        // A fresh host process starts in English, so the app language and
        // the language-dependent rows it draws have to be restored here:
        // nothing else re-applies settings after a crash.
        await syncPluginDisplayLocale(host, getDisplayLocale());
      },
      sidecar: startSidecar,
    },
    afterRestart: () => drainApprovedPlanExecutions(),
    isUnrecoverable: (error) => Boolean(schemaTooNewOf(error)) || isGlibcUnsupportedError(error),
    isShuttingDown: isQuitting,
    onEvent: (event) => {
      const { kind } = event;
      switch (event.phase) {
        case "fatal": {
          if (event.reason === "unrecoverable") {
            const status = fatalStatusFor(kind, event.error);
            if (status) sendToRenderer(IPC.event.hostStatus, status);
            return;
          }
          logger.app(
            "runtime",
            "error",
            kind + " restart limit reached; giving up",
            { code: ErrorCodes.HOST_UNAVAILABLE },
          );
          sendToRenderer(IPC.event.hostStatus, {
            ok: false,
            component: kind,
            fatal: true,
          });
          return;
        }
        case "restarted": {
          logger.app("runtime", "warn", kind + " restarted after crash");
          sendToRenderer(IPC.event.hostStatus, {
            ok: true,
            component: kind,
            restarted: true,
          });
          // The plugin rows were drawn from the dead process: re-read them so a
          // restart is invisible in the Extensions page and the launcher.
          sendToRenderer(IPC.event.pluginChanged, { reason: "hostRestart" });
          return;
        }
        case "restart_failed":
          logger.app("runtime", "error", kind + " restart failed", {
            data: String(event.error),
          });
          return;
        case "restarting":
          return;
      }
    },
  });

  const superviseRestart = (kind: RestartKind): Promise<void> =>
    supervisor.superviseRestart(kind);

  /**
   * Boot outcome pushed once the renderer has mounted. Known unrecoverable
   * failures travel as status tokens the UI can phrase; anything else is the
   * raw error. The architecture check rides along even on success so an Intel
   * build under Rosetta gets a hint instead of silently running slower.
   */
  const bootHostStatus = (bootError: unknown): HostStatusEvent => {
    const status: HostStatusEvent = { ok: !bootError };
    if (bootError) {
      status.component = "host";
      status.fatal = true;
      const schema = schemaTooNewOf(bootError);
      if (schema) {
        status.message = DB_SCHEMA_TOO_NEW_STATUS;
        status.schema = schema;
      } else if (isGlibcUnsupportedError(bootError)) {
        status.message = GLIBC_UNSUPPORTED_STATUS;
      } else {
        status.message = String(bootError);
      }
    }
    const arch = runtimeArch();
    if (arch.mismatch) {
      status.archMismatch = {
        platform: arch.platform,
        processArch: arch.processArch,
        machineArch: arch.machineArch,
      };
    }
    return status;
  };

  const runtimeArch = (): ReturnType<typeof detectRuntimeArch> => {
    if (!runtimeArchCache) {
      runtimeArchCache = detectRuntimeArch();
      if (runtimeArchCache.mismatch) {
        logger.app("lifecycle", "warn", "build is not native to this cpu", {
          data: runtimeArchCache,
        });
      }
    }
    return runtimeArchCache;
  };

  const assertBootActive = (): void => {
    if (isQuitting()) throw new DOMException("Host startup cancelled", "AbortError");
  };

  const bootBackends = async (): Promise<void> => {
    assertBootActive();
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    logger.app("lifecycle", "info", "app boot " + APP_NAME + " " + APP_VERSION, {
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    try {
      await startHost();
    } catch (error) {
      assertBootActive();
      // Only the initial local handshake deadline gets one clean-process retry.
      // startHost has already awaited disposal; remote errors, crashes and
      // post-handshake initialization failures keep their existing outcome.
      if (!(error instanceof HostRpcTimeoutError) || error.method !== "app.handshake" || isQuitting()) {
        throw error;
      }
      logger.app("runtime", "warn", "host startup handshake timed out; retrying once");
      await startHost();
    }
    if (isQuitting()) throw new DOMException("Host startup cancelled", "AbortError");
    // Plugin rows are resolved in the host, so the app language is pushed once
    // the process answers. The startup sequence re-applies it with the stored
    // settings; this keeps a host that boots without that write honest.
    await syncPluginDisplayLocale(runtimeState.host, getDisplayLocale());
    assertBootActive();
    try {
      const stored = await runtimeState.host!.call("settings.get");
      assertBootActive();
      await applyNetworkProxyFromAppSettings(stored);
    } catch {
      assertBootActive();
      await applyNetworkProxyFromAppSettings({ mode: "system" });
    }
    if (isQuitting()) throw new DOMException("Host startup cancelled", "AbortError");
    await startSidecar();
    if (isQuitting()) throw new DOMException("Host startup cancelled", "AbortError");

    // Keep plugin host services wired to live workspace / app metadata.
    plugins.setServices({
      getWorkspacePath: () => {
        try {
          // Best-effort sync cache; refreshed on demand by callers that await host.
          return (globalThis as any).__piWorkspacePath ?? null;
        } catch {
          return null;
        }
      },
      getAppVersion: () => APP_VERSION,
    });
    try {
      const workspace = await runtimeState.host!.call<{
        workspace: { path?: string } | null;
      }>("workspace.get");
      assertBootActive();
      setCurrentWorkspacePath(workspace.workspace?.path ?? null);
    } catch {
      assertBootActive();
      setCurrentWorkspacePath(null);
    }

    // Restore enabled plugins.
    try {
      const listed = await runtimeState.host!.call<{ plugins: any[] }>("plugins.list");
      assertBootActive();
      rememberPluginScopes(listed.plugins ?? []);
      for (const plugin of listed.plugins ?? []) {
        if (plugin.enabled && plugin.path) {
          try {
            await plugins.loadFromPath(plugin.path, plugin.permissions ?? [], {
              development: plugin.source === "dev",
              legacyRegisteredId: plugin.id,
            });
            assertBootActive();
            // Dev plugins keep hot reload across restarts: the folder was picked
            // once, and the edit loop should not have to pick it again.
            if (plugin.source === "dev") plugins.watchDevPlugin(plugin.id);
            logger.app("plugin", "info", "plugin restored", {
              pluginId: plugin.id,
            });
          } catch (error) {
            assertBootActive();
            logger.app("plugin", "error", "plugin restore failed", {
              pluginId: plugin.id,
              data: String(error),
            });
          }
        }
      }
    } catch (error) {
      assertBootActive();
      logger.app("plugin", "error", "plugin list failed", {
        data: String(error),
      });
    }

    // The user's MCP servers are only registered here; each one connects the
    // first time a session that can see it is assembled.
    assertBootActive();
    try {
      await refreshUserMcp();
    } finally {
      assertBootActive();
    }
    await drainApprovedPlanExecutions().catch((error) => {
      assertBootActive();
      logger.app("runtime", "warn", "queued approved plan drain failed", {
        data: String(error),
      });
    });
    assertBootActive();
  };

  return { superviseRestart, bootHostStatus, runtimeArch, bootBackends };
}
