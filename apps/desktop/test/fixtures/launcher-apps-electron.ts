import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { IPC, err, ok } from "@asterdesk/shared";
import { registerLauncherAppsIpc } from "../../electron/main/ipc/launcher-apps-ipc";
import { createLocalAppCatalog, type LocalAppDeps } from "../../electron/main/local-apps";
import type { IpcRegistrar } from "../../electron/main/ipc/types";

const directory = process.argv[2];
assert.ok(directory, "isolated fixture directory is required");
app.setPath("userData", join(directory, "profile"));
app.setPath("sessionData", join(directory, "profile"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
const result: { checks: string[]; opened: string[]; plugins: string[]; error?: string } = {
  checks: [], opened: [], plugins: [],
};
let finishing = false;
function finish(code: number, error?: unknown) {
  if (finishing) return;
  finishing = true;
  if (error) result.error = error instanceof Error ? error.stack : String(error);
  writeFileSync(join(directory, "result.json"), JSON.stringify(result, null, 2));
  app.exit(code);
}
function check(name: string, condition: unknown) {
  assert.ok(condition, name);
  result.checks.push(name);
}
process.on("uncaughtException", error => finish(1, error));
setTimeout(() => finish(1, new Error("launcher Electron acceptance watchdog")), 45000).unref();

app.whenReady().then(async () => {
  const shortcutRoot = "C:/Fixture/StartMenu";
  const shortcuts = ["Alpha Editor", "Zeta Viewer", "消失应用"].map(name => `${shortcutRoot}/${name}.lnk`);
  const targets = ["C:/Fixture/Apps/alpha.exe", "C:/Fixture/Apps/zeta.exe", "C:/Fixture/Apps/missing.exe"];
  const missing = new Set<string>();
  let launchBarrier: Promise<void> | null = null;
  let launchStarted: (() => void) | undefined;
  const deps: LocalAppDeps = {
    platform: "win32", startMenuDirs: [shortcutRoot], appDirectories: [],
    listFiles: async () => [], readText: async () => "",
    pathExists: async target => [...shortcuts, ...targets].includes(target) && !missing.has(target),
    listShortcutTargets: async root => root === shortcutRoot ? shortcuts : [],
    readShortcutLink: path => {
      const index = shortcuts.indexOf(path);
      return index < 0 ? null : { target: targets[index], args: "--profile fixture" };
    },
    readBundleExecutable: () => null, getFileIcon: async () => null,
    openPath: async target => {
      result.opened.push(target);
      launchStarted?.();
      if (launchBarrier) await launchBarrier;
      return "";
    },
    launchExecutable: async () => { throw new Error("Windows fixture must open the installed shortcut"); },
  };
  const catalog = createLocalAppCatalog(deps);
  const discovered = await catalog.list();
  assert.equal(discovered.length, 3);
  const alpha = discovered.find(item => item.name === "Alpha Editor")!;
  const zeta = discovered.find(item => item.name === "Zeta Viewer")!;
  const stale = discovered.find(item => item.name === "消失应用")!;
  const win = new BrowserWindow({ width: 760, height: 640, show: false,
    webPreferences: { preload: join(directory, "preload.cjs"), sandbox: true,
      contextIsolation: true, backgroundThrottling: false } });
  const wrap: IpcRegistrar["handleWithEvent"] = (channel, handler) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      try { return ok(await handler(event, ...args)); }
      catch (error) {
        const code = error && typeof error === "object" && "errorCode" in error && typeof error.errorCode === "string"
          ? error.errorCode : "INTERNAL";
        return err(code, error instanceof Error ? error.message : String(error));
      }
    });
  };
  let releaseAppList = () => {};
  const appListBarrier = new Promise<void>(resolve => { releaseAppList = resolve; });
  registerLauncherAppsIpc({ registrar: { handleWithEvent: wrap }, getPluginLauncherWindow: () => win,
    localApps: { list: async () => { await appListBarrier; return catalog.list(); }, launch: id => catalog.launch(id) } });
  ipcMain.handle(IPC.invoke.settingsGet, () => ok({ theme: "dark", language: "en" }));
  ipcMain.handle(IPC.invoke.pluginList, () => ok({ plugins: [{
    id: "fixture.panel", name: "Fixture Plugin", description: "Existing plugin panel",
    enabled: true, status: "ready", version: "1.0.0", ui: { panel: "index.html" },
  }] }));
  ipcMain.handle(IPC.invoke.pluginOpenPanel, (_event, id: string) => {
    assert.equal(id, "fixture.panel"); result.plugins.push(id); return ok({ opened: true });
  });
  let dismissed = 0;
  ipcMain.handle(IPC.invoke.pluginLauncherDismiss, () => { dismissed++; return ok({}); });
  const evaluate = (script: string) => win.webContents.executeJavaScript(script);
  const wait = (condition: string) => evaluate(`launcherFixture.waitFor(() => ${condition})`);
  const query = async (value: string) => {
    await evaluate(`(() => {
      const input = document.querySelector('.plugin-launcher-input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(`document.querySelector('.plugin-launcher-input').value === ${JSON.stringify(value)}`);
  };
  const click = async (selector: string) => {
    const point = await evaluate(`(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) }; })()`);
    win.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
    win.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
  };
  const row = (id: string) => `.plugin-launcher-row[data-launcher-key=${JSON.stringify(`app:${id}`)}]`;
  const reopen = async () => {
    win.webContents.send(IPC.event.pluginLauncherShown);
    await wait("document.querySelector('.plugin-launcher-input').value === '' && !document.querySelector('.plugin-launcher-option:disabled')");
  };
  await win.loadFile(join(directory, "index.html"));
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1 && document.querySelector('.plugin-launcher-option').textContent.includes('Fixture Plugin') && !document.querySelector('.plugin-launcher-option:disabled')");
  await click(".plugin-launcher-option");
  await wait("localStorage.getItem('pi.desktop.pluginLaunchHistory') !== null");
  check("existing plugin opens while OS application discovery is still pending", result.plugins.length === 1 && dismissed === 1 && result.opened.length === 0);
  releaseAppList();
  await evaluate("localStorage.clear()");
  result.plugins.length = 0;
  dismissed = 0;
  const discoveryReloaded = new Promise<void>(resolve => win.webContents.once("did-finish-load", () => resolve()));
  win.reload();
  await discoveryReloaded;
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 4");
  check("installed apps and existing plugins share the real launcher", true);
  await evaluate("document.querySelector('.plugin-launcher-input').focus()");
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Down" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Down" });
  await wait("document.querySelectorAll('.plugin-launcher-entry-cell')[1].getAttribute('aria-selected') === 'true'");
  check("arrow navigation changes the accessible selected result", true);
  const publicCatalog = await evaluate(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.pluginLauncherApps)})`);
  check("catalog sends opaque IDs and labels without launch paths or arguments", publicCatalog.ok && publicCatalog.data.apps.length === 3 &&
    publicCatalog.data.apps.every((entry: Record<string, unknown>) => !["launchTarget", "launchArgs", "shortcutPath", "iconPath"].some(key => key in entry)));

  await query("zeta");
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1 && document.querySelector('.plugin-launcher-option').textContent.includes('Zeta Viewer')");
  await wait("document.querySelector('.plugin-launcher-entry-cell')?.getAttribute('aria-selected') === 'true'");
  await evaluate("document.querySelector('.plugin-launcher-input').focus()");
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  await wait("JSON.parse(localStorage.getItem('pi.desktop.launcherPreferences.v1'))?.recent.length === 1");
  check("search and Enter launch the installed shortcut, preserving its arguments", result.opened.length === 1 && result.opened[0] === shortcuts[1]);
  check("successful launch dismisses the launcher", dismissed === 1);
  await reopen();
  await wait("document.querySelector('.plugin-launcher-option').textContent.includes('Zeta Viewer')");
  check("reopening orders the last launched app first", true);

  await click(`${row(alpha.id)} .plugin-launcher-pin`);
  await wait(`document.querySelector(${JSON.stringify(`${row(alpha.id)} .plugin-launcher-pin`)}).getAttribute('aria-pressed') === 'true'`);
  check("pinning does not launch or dismiss", result.opened.length === 1 && dismissed === 1);
  const reloaded = new Promise<void>(resolve => win.webContents.once("did-finish-load", () => resolve()));
  win.reload();
  await reloaded;
  await wait(`document.querySelector('.plugin-launcher-option')?.textContent.includes('Alpha Editor') && document.querySelector(${JSON.stringify(`${row(alpha.id)} .plugin-launcher-pin`)})?.getAttribute('aria-pressed') === 'true'`);
  check("pin survives renderer reload and outranks recency", true);
  await query("alpha");
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1");
  await click(".plugin-launcher-option");
  await wait("JSON.parse(localStorage.getItem('pi.desktop.launcherPreferences.v1'))?.recent.length === 2");
  check("pointer activation follows the same ID-only app launch path", result.opened.length === 2 && result.opened[1] === shortcuts[0]);

  await reopen();
  await query("Fixture Plugin");
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1 && document.querySelector('.plugin-launcher-option').textContent.includes('Fixture Plugin')");
  await click(".plugin-launcher-option");
  await wait("localStorage.getItem('pi.desktop.pluginLaunchHistory') !== null");
  check("existing plugin opening and legacy history remain functional", result.plugins.length === 1 && result.opened.length === 2);

  await reopen();
  await query("xiaoshi");
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1 && document.querySelector('.plugin-launcher-option').textContent.includes('消失应用')");
  await evaluate("document.querySelector('.plugin-launcher-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))");
  check("pinyin search works and composition Enter never launches", result.opened.length === 2);
  missing.add(targets[2]);
  const beforeStale = dismissed;
  await click(".plugin-launcher-option");
  await wait("document.querySelector('[role=alert]')?.textContent.includes('no longer installed')");
  check("removed app reports a visible error without opening or dismissal", result.opened.length === 2 && dismissed === beforeStale);

  const invalidPath = await evaluate(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.pluginLauncherOpenApp)}, { appId: 'C:/Fixture/arbitrary.exe' })`);
  const extraPath = await evaluate(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.pluginLauncherOpenApp)}, { appId: ${JSON.stringify(zeta.id)}, path: 'C:/Fixture/arbitrary.exe' })`);
  const invented = await evaluate(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.pluginLauncherOpenApp)}, { appId: 'app:not-discovered' })`);
  check("paths, extra launch fields and undiscovered IDs are refused", !invalidPath.ok && !extraPath.ok && !invented.ok && result.opened.length === 2);

  missing.delete(targets[2]);
  await catalog.refresh();
  await reopen();
  await query("xiaoshi");
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1 && document.querySelector('.plugin-launcher-option').textContent.includes('消失应用')");
  await click(".plugin-launcher-option");
  await wait(`JSON.parse(localStorage.getItem('pi.desktop.launcherPreferences.v1'))?.recent.some(row => row.key === ${JSON.stringify(`app:${stale.id}`)})`);
  check("a reinstalled application can be rediscovered and retried", result.opened.length === 3 && result.opened[2] === shortcuts[2]);

  await reopen();
  await query("alpha");
  await wait("document.querySelectorAll('.plugin-launcher-option').length === 1");
  let releaseLaunch = () => {};
  launchBarrier = new Promise<void>(resolve => { releaseLaunch = resolve; });
  const started = new Promise<void>(resolve => { launchStarted = resolve; });
  const beforePending = dismissed;
  await click(".plugin-launcher-option");
  await started;
  await wait("document.querySelector('.plugin-launcher-option:disabled') !== null");
  win.webContents.send(IPC.event.pluginLauncherShown);
  await wait("document.querySelector('.plugin-launcher-input').value === '' && document.querySelector('.plugin-launcher-option:disabled') !== null");
  await evaluate("document.querySelector('.plugin-launcher-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
  releaseLaunch();
  await wait("!document.querySelector('.plugin-launcher-option:disabled')");
  launchBarrier = null;
  launchStarted = undefined;
  check("re-showing during a launch keeps one in-flight operation and prevents stale dismissal", result.opened.length === 4 && dismissed === beforePending);

  const other = new BrowserWindow({ show: false, webPreferences: {
    preload: join(directory, "preload.cjs"), sandbox: true, contextIsolation: true,
  } });
  await other.loadURL("about:blank");
  const forbiddenList = await other.webContents.executeJavaScript(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.pluginLauncherApps)})`);
  const forbiddenOpen = await other.webContents.executeJavaScript(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.pluginLauncherOpenApp)}, { appId: ${JSON.stringify(alpha.id)} })`);
  check("another renderer cannot list or launch applications", !forbiddenList.ok && forbiddenList.error.code === "PERMISSION_DENIED" &&
    !forbiddenOpen.ok && forbiddenOpen.error.code === "PERMISSION_DENIED" && result.opened.length === 4);
  other.destroy();
  win.destroy();
  finish(0);
}).catch(error => finish(1, error));
