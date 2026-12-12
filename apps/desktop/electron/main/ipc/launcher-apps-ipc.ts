import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { IPC, type LauncherAppEntry } from "@asterdesk/shared";
import { createDefaultLocalAppDeps, createLocalAppCatalog, type LocalAppCatalog } from "../local-apps";
import type { IpcRegistrar } from "./types";

type Dependencies = {
  registrar: Pick<IpcRegistrar, "handleWithEvent">;
  getPluginLauncherWindow: () => BrowserWindow | null;
  localApps?: Pick<LocalAppCatalog, "list" | "launch"> & Partial<Pick<LocalAppCatalog, "diagnostics">>;
  onScanDiagnostics?: (count: number) => void;
};

/** Window-scoped capability; never registered for internal/plugin or RACP calls. */
export function registerLauncherAppsIpc({
  registrar,
  getPluginLauncherWindow,
  localApps,
  onScanDiagnostics,
}: Dependencies): void {
  let pendingCatalog: Promise<NonNullable<Dependencies["localApps"]>> | undefined;
  const catalog = () => {
    if (localApps) return Promise.resolve(localApps);
    if (!pendingCatalog) {
      pendingCatalog = createDefaultLocalAppDeps().then((deps) => createLocalAppCatalog(deps))
        .catch((error: unknown) => { pendingCatalog = undefined; throw error; });
    }
    return pendingCatalog;
  };
  const assertLauncher = (event: IpcMainInvokeEvent): void => {
    const launcher = getPluginLauncherWindow();
    if (!launcher || launcher.isDestroyed() ||
      event.sender.id !== launcher.webContents.id ||
      event.senderFrame !== launcher.webContents.mainFrame) {
      throw Object.assign(new Error("only the launcher may access local applications"), {
        errorCode: "PERMISSION_DENIED",
      });
    }
  };

  registrar.handleWithEvent(IPC.invoke.pluginLauncherApps, async (event): Promise<{ apps: LauncherAppEntry[] }> => {
    assertLauncher(event);
    const currentCatalog = await catalog();
    const apps = await currentCatalog.list();
    assertLauncher(event);
    const diagnosticCount = currentCatalog.diagnostics?.().length ?? 0;
    if (diagnosticCount > 0) onScanDiagnostics?.(diagnosticCount);
    return { apps: apps.map(({ id, name, executableName, source, iconDataUrl }) => ({
      id, name: name.slice(0, 200), source,
      ...(executableName ? { executableName: executableName.slice(0, 200) } : {}),
      ...(iconDataUrl?.startsWith("data:image/png;base64,") && iconDataUrl.length <= 32_768 ? { iconDataUrl } : {}),
    })) };
  });

  registrar.handleWithEvent(IPC.invoke.pluginLauncherOpenApp, async (event, request: unknown): Promise<{ ok: true }> => {
    assertLauncher(event);
    if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).some((key) => key !== "appId") ||
      !("appId" in request) || typeof request.appId !== "string" ||
      !/^app:[a-z0-9-]+$/.test(request.appId) || request.appId.length > 512) {
      throw Object.assign(new Error("a discovered application id is required"), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    const apps = await catalog();
    assertLauncher(event);
    await apps.launch(request.appId);
    return { ok: true };
  });
}
