import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, webContents } from "electron";
import { BrowserPane } from "../../electron/main/browser-view";
import { BrowserHost } from "../../electron/main/browser-host";
import { PluginPanelHost } from "../../electron/main/plugin-panel-host";
import { PluginViewHost } from "../../electron/main/plugin-view-host";
import { PluginRuntime } from "../../electron/main/plugin-runtime";
import { workPanelSurfaces } from "../../electron/main/work-panel-surface";
import { createBrowserMuteControl } from "../../electron/main/browser-mute-control";
import { createBrowserTabAccessReader, createBrowserTabHandoff } from "../../electron/main/browser-tab-handoff";

const [directory, root] = process.argv.slice(2);
app.setPath("userData", join(directory, "profile"));
app.setPath("sessionData", join(directory, "profile"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
const report = { checks: [] };
let finishing = false;
function finish(code, error) {
  if (finishing) return;
  finishing = true;
  if (error) report.error = error.stack || String(error);
  writeFileSync(join(directory, "result.json"), JSON.stringify(report, null, 2));
  app.exit(code);
}
function check(name, value) { assert.ok(value, name); report.checks.push(name); }
process.on("uncaughtException", error => finish(1, error));
setTimeout(() => finish(1, Error("browser mute acceptance watchdog")), 45000).unref();
async function until(predicate, name) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw Error(`Timed out: ${name}`);
}
const owner = sessionId => ({ sessionId, tabId: `session:${sessionId}:plugin:pi.browser/browser` });
const payload = (sessionId, muted) => ({ ...owner(sessionId), muted });

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, webviewTag: true,
      preload: join(directory, "preload.cjs"), backgroundThrottling: false } });
  win.webContents.on("will-attach-webview", (event, preferences, params) => {
    if (!workPanelSurfaces.authorize(win.webContents, preferences, params)) event.preventDefault();
  });
  const views = new PluginViewHost();
  views.setWindow(win);
  const emit = state => views.broadcast("browser:state", state);
  const pane = new BrowserPane(emit);
  pane.setWindow(win);
  const host = new BrowserHost({ pane, isPluginLoaded: () => true, getFileRoots: async () => [{ path: directory }], onState: emit });
  views.onSurface = surface => host.setChromeSurface(surface);
  const runtime = new PluginRuntime({
    hostEntry: join(root, "apps/desktop/electron/main/plugin-host-process.mjs"),
    getAppearance: () => ({ baseTheme: "dark", locale: "en" }),
    browser: {
      setAudioMutedFromChrome: createBrowserMuteControl(views, host),
      setAgentAccessFromChrome: createBrowserTabHandoff(views, host),
      getAgentAccessForView: createBrowserTabAccessReader(views, host),
      navigate: (input, session, announce) => host.navigate(input, session, announce),
      action: (action, session) => host.action(action, session),
      setBounds: (plugin, bounds) => host.setGuestHole(plugin, bounds),
      setVisible: () => {}, getState: () => host.getState(), getHistory: async () => [],
      openExternal: () => {}, snapshot: () => host.snapshot(), screenshot: () => host.screenshot(),
      click: uid => host.click(uid), fill: (uid, text) => host.fill(uid, text),
      evaluate: text => host.evaluate(text), console: () => host.console(),
      cdp: (method, params) => host.cdpCommand(method, params), automation: () => { throw Error("not exercised"); },
    },
  });
  const panels = new PluginPanelHost((...args) => runtime.invokePanelBridge(...args));
  panels.addSenderResolver(id => views.pluginIdForSender(id));
  const pluginDir = join(root, "apps/desktop/resources/plugins/pi.browser");
  await runtime.loadFromPath(pluginDir);
  await win.loadFile(join(directory, "index.html"));
  views.open({ pluginId: "pi.browser", viewId: "browser", locale: "en", theme: "dark", htmlPath: join(pluginDir, "views/browser.html") });
  views.setBounds({ x: 0, y: 0, width: 850, height: 600 });
  views.setVisible("pi.browser", "browser", true, owner("A"));
  let chrome;
  await until(() => { chrome = webContents.getAllWebContents().find(wc => wc.getURL().includes("pi.browser/views/browser.html")); return chrome; }, "browser chrome");
  const js = expression => chrome.executeJavaScript(expression);
  await until(() => js("!!document.querySelector('#mute')"), "mute button");
  check("no-page chrome disables mute", await js("document.querySelector('#mute').disabled"));
  // Keep plugin fixture writes outside the page's production live-reload watcher.
  const pageDirectory = join(directory, "page");
  mkdirSync(pageDirectory);
  const pagePath = join(pageDirectory, "page.html");
  writeFileSync(pagePath, '<!doctype html><input value="retained"><h1>Offline mute fixture</h1>');
  async function select(session) {
    host.setChromeSession(session, owner(session).tabId);
    views.setVisible("pi.browser", "browser", true, owner(session));
    await host.navigate({ path: pagePath }, undefined, false);
    await until(() => js(`!document.querySelector('#mute').disabled`), "enabled chrome");
    await until(() => pane.getWebContents(), "page navigation commit");
    const page = pane.getWebContents();
    return page;
  }
  const a = await select("A");
  const origin = await a.executeJavaScript("performance.timeOrigin");
  await js("document.querySelector('#mute').click()");
  await until(() => a.isAudioMuted(), "native audio mute");
  check("production button mutes the owned Electron guest", a.isAudioMuted());
  await until(() => js("document.querySelector('#mute').getAttribute('aria-pressed') === 'true'"), "pressed state");
  check("accessible mute state and unmute label follow host", await js("document.querySelector('#mute').title === 'Unmute tab'"));
  const reloaded = new Promise(resolve => a.once("did-finish-load", resolve));
  host.action("reload");
  await reloaded;
  const reloadedOrigin = await a.executeJavaScript("performance.timeOrigin");
  check("navigation preserves mute", a.isAudioMuted());
  const b = await select("B");
  check("another session starts unmuted", !b.isAudioMuted() && b !== a);
  const invoke = value => js(`window.pluginBridge.invoke('pi.browser.setAudioMuted', ${JSON.stringify(value)})`);
  check("stale session and tab cannot change the hidden guest", !(await invoke(payload("A", false))).ok && a.isAudioMuted());
  check("nonboolean mute is refused", !(await invoke(payload("B", "true"))).ok && !b.isAudioMuted());
  views.setVisible("pi.browser", "browser", false);
  check("hidden chrome cannot mutate even with valid identifiers", !(await invoke(payload("B", true))).ok && !b.isAudioMuted());
  views.setVisible("pi.browser", "browser", true, owner("B"));
  check("background calls cannot manufacture sender context", !(await runtime.invokePanelBridge("pi.browser", "pi.browser.setAudioMuted", payload("B", true))).ok);
  check("untrusted frame context is refused", !(await runtime.invokePanelBridge("pi.browser", "pi.browser.setAudioMuted", payload("B", true), { senderId: chrome.id, senderIsMainFrame: false })).ok);
  check("another renderer cannot impersonate the browser view", !(await runtime.invokePanelBridge("pi.browser", "pi.browser.setAudioMuted", payload("B", true), { senderId: win.webContents.id, senderIsMainFrame: true })).ok);
  check("a forged payload sender does not become trusted context", !(await invoke({ ...payload("B", true), senderId: 99999, sessionId: "A" })).ok);
  const invokeAccess = value => js(`window.pluginBridge.invoke('pi.browser.setAgentAccess', ${JSON.stringify(value)})`);
  const accessPayload = (sessionId, shared) => ({ ...owner(sessionId), shared });
  check("background calls cannot manufacture handoff context", !(await runtime.invokePanelBridge("pi.browser", "pi.browser.setAgentAccess", accessPayload("B", true))).ok);
  check("untrusted frame cannot hand off a tab", !(await runtime.invokePanelBridge("pi.browser", "pi.browser.setAgentAccess", accessPayload("B", true), { senderId: chrome.id, senderIsMainFrame: false })).ok);
  check("another renderer cannot hand off a tab", !(await runtime.invokePanelBridge("pi.browser", "pi.browser.setAgentAccess", accessPayload("B", true), { senderId: win.webContents.id, senderIsMainFrame: true })).ok);
  check("forged handoff payload cannot choose another session", !(await invokeAccess({ ...accessPayload("A", true), senderId: 99999 })).ok);
  await assert.rejects(host.snapshot("B"), /No shared browser tab/);
  await b.executeJavaScript("window.__gameState = 42; document.querySelector('input').value = 'kept'; document.querySelector('h1').textContent = 'Game ready 42'; true");
  const gameOrigin = await b.executeJavaScript("performance.timeOrigin");
  await until(() => js("!document.querySelector('#agent-access').disabled && document.querySelector('#agent-access').title === 'Let Agent use this tab'"), "enabled handoff button");
  await js("document.querySelector('#agent-access').click()");
  await until(() => js("document.querySelector('#agent-access').getAttribute('aria-pressed') === 'true'"), "shared tab state");
  check("production button grants the current session access", (await host.snapshot("B")).tree.includes("Game ready 42") && await js("document.querySelector('#agent-access').title === 'Stop Agent access to this tab'"));
  check("handoff preserves the live page, its input and document identity", await b.executeJavaScript("window.__gameState === 42 && document.querySelector('input').value === 'kept' && performance.timeOrigin === " + gameOrigin) && pane.getWebContents() === b);
  views.setVisible("pi.browser", "browser", false);
  check("hidden chrome cannot revoke or replace handoff", !(await invokeAccess(accessPayload("B", false))).ok && (await host.snapshot("B")).tree.includes("Game ready 42"));
  views.setVisible("pi.browser", "browser", true, owner("B"));
  await until(() => js("document.querySelector('#agent-access').getAttribute('aria-pressed') === 'true' && !document.querySelector('#agent-access').disabled"), "reconnected handoff state");
  check("reopened browser chrome still reads the shared page", (await host.snapshot("B")).tree.includes("Game ready 42"));
  await js("document.querySelector('#agent-access').click()");
  await until(() => js("document.querySelector('#agent-access').getAttribute('aria-pressed') === 'false'"), "revoked access state");
  check("production button revokes access without navigating or destroying the page", b.isDestroyed() === false && pane.getWebContents() === b && await b.executeJavaScript("window.__gameState === 42 && performance.timeOrigin === " + gameOrigin));
  await assert.rejects(host.snapshot("B"), /No shared browser tab/);
  const otherPlugin = join(directory, "other-plugin");
  mkdirSync(otherPlugin);
  writeFileSync(join(otherPlugin, "main.js"), "module.exports = {};");
  writeFileSync(join(otherPlugin, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "fixture.browser", name: "Fixture", version: "1.0.0", main: "main.js", permissions: ["browser.cdp"] }));
  await runtime.loadFromPath(otherPlugin);
  await assert.rejects(runtime.invokePanelBridge("fixture.browser", "pi.browser.setAudioMuted", payload("B", true), { senderId: chrome.id, senderIsMainFrame: true }), { code: "PERMISSION_DENIED" });
  check("another plugin with browser permission cannot use private mute", !b.isAudioMuted());
  await assert.rejects(runtime.invokePanelBridge("fixture.browser", "pi.browser.setAgentAccess", accessPayload("B", true), { senderId: chrome.id, senderIsMainFrame: true }), { code: "PERMISSION_DENIED" });
  await assert.rejects(runtime.invokePanelBridge("fixture.browser", "pi.browser.getAgentAccess", accessPayload("B", true), { senderId: chrome.id, senderIsMainFrame: true }), { code: "PERMISSION_DENIED" });
  await runtime.unload("fixture.browser");
  await js(`new Promise(resolve => {const frame=document.createElement('iframe');frame.src='about:blank';frame.onload=resolve;document.body.append(frame)})`);
  const subframe = chrome.mainFrame.frames[0];
  check("iframe cannot access the privileged bridge", await subframe.executeJavaScript("typeof window.pluginBridge === 'undefined'"));
  host.setChromeSession("A", owner("A").tabId);
  await until(() => js("document.querySelector('#mute').getAttribute('aria-pressed') === 'true'"), "restored mute");
  check("returning to the retained tab restores mute without reloading", pane.getWebContents() === a && a.isAudioMuted());
  check("tab selection preserves page input", await a.executeJavaScript("document.querySelector('input').value === 'retained'"));
  check("selection does not reload the document", reloadedOrigin > origin && await a.executeJavaScript("performance.timeOrigin") === reloadedOrigin);
  await js("document.querySelector('#mute').click()");
  await until(() => !a.isAudioMuted(), "unmute");
  check("production button unmutes the owned guest", !a.isAudioMuted());
  host.disposeTab(owner("A").tabId);
  const fresh = await select("A");
  check("closed tab releases mute state", fresh !== a && !fresh.isAudioMuted());
  await runtime.loadFromPath(pluginDir, ["ui.view", "agent.tool.register"]);
  views.broadcast("appearance:changed", { baseTheme: "light", locale: "zh-CN" });
  await until(() => js("document.querySelector('#mute').title === '静音此标签页'"), "localized mute control");
  await js("document.querySelector('#mute').click()");
  await until(() => js("!document.querySelector('#audio-status').hidden"), "visible failure");
  check("revoked permission leaves audio unchanged and shows localized failure", !fresh.isAudioMuted() && await js("document.querySelector('#audio-status').textContent === '无法更改标签页音频'"));
  check("failed operation restores the enabled control", await js("!document.querySelector('#mute').disabled"));
  await js("document.querySelector('#agent-access').click()");
  await until(() => js("!document.querySelector('#agent-status').hidden"), "visible handoff failure");
  check("revoked permission cannot hand off and shows localized failure", await js("document.querySelector('#agent-status').textContent === '无法更改 Agent 使用权限'"));
  check("failed handoff restores its enabled control", await js("!document.querySelector('#agent-access').disabled") && await host.snapshot("A").catch(error => error.message.includes("No shared browser tab")));
  await runtime.unload("pi.browser");
  views.dispose(); pane.dispose(); win.destroy();
  finish(0);
}).catch(error => finish(1, error));
