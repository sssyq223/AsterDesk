// Actual React hook + catalog store + notification IPC + native minimize/restore.
// All notifications and Host replies are synthetic; no production profile is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "asterdesk-notification-focus-"));
const source = path => JSON.stringify(join(desktop, path).replaceAll("\\", "/"));
mkdirSync(join(root, "build"));
copyFileSync(join(desktop, "build/taskbar-badges.png"), join(root, "build/taskbar-badges.png"));
writeFileSync(join(root, "index.html"), '<!doctype html><title>AsterDesk notification regression</title><div id="root"></div><script type="module" src="renderer.js"></script>');
writeFileSync(join(root, "api.ts"), `export const api = {
  listNotifications: () => window.notificationFixture.list(),
  markNotificationRead: id => window.notificationFixture.markRead(id),
  onAgentEvent: () => () => {},
  showNativeNotification: async () => ({ shown: false }),
};`);
writeFileSync(join(root, "store.ts"), `
import { create } from 'zustand';
import { createCatalogSlice } from ${source("src/stores/slices/catalog-slice.ts")};
export const useAppStore = create((set, get) => ({
  page: 'chat', activeSessionId: 'a', sessions: [], notifications: [],
  unreadNotificationCount: 0, sessionOutcomes: {}, showToast: () => {},
  ...createCatalogSlice({ get, set, catalogRuntime: {}, sessionRuntime: {},
    decorateSessions: rows => rows,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
  }),
}));`);
writeFileSync(join(root, "renderer.tsx"), `
import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { useAppStore } from './store';
import { useMemoryNotifications } from ${source("src/features/app/useMemoryNotifications.ts")};
let ready;
window.ready = new Promise(resolve => { ready = resolve; });
function Fixture() {
  useMemoryNotifications();
  const page = useAppStore(s => s.page), selecting = useAppStore(s => s.selectingSessionId);
  const count = useAppStore(s => s.unreadNotificationCount);
  useEffect(() => { ready(); return window.notificationFixture.onNotification(item => useAppStore.getState().receiveNotification(item)); }, []);
  return <main id="view" data-page={page} data-selecting={selecting ?? ''}>Unread: {count}</main>;
}
window.fixture = {
  get: () => useAppStore.getState(), set: patch => useAppStore.setState(patch),
  waitFor: predicate => new Promise((resolve, reject) => {
    let off = () => {};
    const cleanup = () => { off(); clearTimeout(timer); window.removeEventListener('focus', check); window.removeEventListener('blur', check); document.removeEventListener('visibilitychange', check); };
    const check = () => { if (predicate()) { cleanup(); resolve(); } };
    const timer = setTimeout(() => { cleanup(); reject(Error('notification focus condition timed out: ' + predicate)); }, 7000);
    off = useAppStore.subscribe(check);
    window.addEventListener('focus', check); window.addEventListener('blur', check); document.addEventListener('visibilitychange', check); check();
  }),
};
await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: {} } } });
createRoot(document.getElementById('root')).render(<Fixture />);
`);
writeFileSync(join(root, "preload.ts"), `
import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '@asterdesk/shared';
contextBridge.exposeInMainWorld('notificationFixture', {
  list: () => ipcRenderer.invoke(IPC.invoke.notificationList),
  view: sessionId => ipcRenderer.invoke(IPC.invoke.notificationSetViewingSession, { sessionId }),
  markRead: id => ipcRenderer.invoke(IPC.invoke.notificationMarkRead, { id }),
  onNotification: handler => { const listener = (_event, payload) => handler(payload.notification); ipcRenderer.on(IPC.event.notificationChanged, listener); return () => ipcRenderer.removeListener(IPC.event.notificationChanged, listener); },
});
`);
writeFileSync(join(root, "main.ts"), `
import assert from 'node:assert/strict';
import { app, BrowserWindow, ipcMain } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { IPC } from '@asterdesk/shared';
import { registerNotificationIpc } from ${source("electron/main/ipc/notification-ipc.ts")};
import { createDesktopNotifications } from ${source("electron/main/desktop-notifications.ts")};
const root = ${JSON.stringify(root)}, result = { checks: [], readIds: [] };
app.setPath('userData', join(root, 'profile')); app.setPath('sessionData', join(root, 'profile'));
app.setAppUserModelId('net.aiuo.asterdesk.focus-test.' + process.pid);
let finishing = false;
function finish(code, error) { if (finishing) return; finishing = true; if (error) result.error = String(error.stack || error); writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2)); app.exit(code); }
function check(name, ok) { assert.ok(ok, name); result.checks.push(name); }
process.on('uncaughtException', error => finish(1, error));
setTimeout(() => finish(1, Error('notification focus integration watchdog')), 35000).unref();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 480, height: 180, show: false,
    webPreferences: { preload: join(root, 'preload.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.on('console-message', (_event, level, message) => console.log('renderer:', message));
  const evaluate = script => win.webContents.executeJavaScript(script);
  let notifications = [], overlay = '';
  const host = { call: async (method, input) => {
    if (method === 'notification.list') return { notifications, unreadCount: notifications.filter(item => !item.readAt).length };
    assert.equal(method, 'notification.markRead');
    notifications = notifications.map(item => item.id === input.id ? { ...item, readAt: 'now' } : item);
    result.readIds.push(input.id); return { ok: true };
  } };
  const target = { isDestroyed: () => win.isDestroyed(), isVisible: () => win.isVisible(), isMinimized: () => win.isMinimized(), isFocused: () => win.isFocused(), on: (...args) => win.on(...args), once: (...args) => win.once(...args), removeListener: (...args) => win.removeListener(...args), setOverlayIcon: (image, label) => { overlay = label; win.setOverlayIcon(image, label); } };
  let viewingSessionId = 'a';
  const handles = [];
  const { nativeNotifications, refreshTaskbarBadge: refresh } = createDesktopNotifications({
    getWindow: () => target, getHost: () => host, getViewingSessionId: () => viewingSessionId,
    activate: () => {}, log: () => {}, onBadgeError: reason => { throw Error(reason); },
    createNotification: options => {
      const handle = Object.assign(new EventEmitter(), { options,
        show() { this.emit('show'); }, close() { this.closed = true; this.emit('close'); } });
      handles.push(handle); return handle;
    },
  });
  registerNotificationIpc({ registrar: { handle: (channel, handler) => ipcMain.handle(channel, (_event, input) => handler(input)) },
    getHost: () => host, setViewingSessionId: id => { viewingSessionId = id; }, refreshTaskbarBadge: refresh, showNativeNotification: nativeNotifications.show });
  await win.loadFile(join(root, 'index.html')); await evaluate('window.ready');
  win.show(); win.focus();
  await evaluate('fixture.waitFor(() => document.hasFocus() && document.visibilityState === "visible")');
  const minimize = async () => { const minimized = new Promise(resolve => win.once('minimize', resolve)); win.minimize(); await minimized; await evaluate('fixture.waitFor(() => !document.hasFocus() || document.visibilityState === "hidden")'); };
  const restore = () => { win.restore(); win.show(); win.focus(); };
  const push = (id, sessionId, kind = 'task.completed', extra = {}) => {
    const item = { id, sessionId, kind, sessionTitle: sessionId, turnId: id, createdAt: '2026-12-06T10:00:00Z', ...extra };
    notifications.unshift(item); void refresh.observe(item); win.webContents.send(IPC.event.notificationChanged, { notification: item });
  };
  await minimize();
  await nativeNotifications.show({ id: 'approval-a', sessionId: 'a', kind: 'interactive', title: 'Approval', body: 'Approve the command' });
  await nativeNotifications.show({ id: 'approval-b', sessionId: 'b', kind: 'interactive', title: 'Approval', body: 'Approve other work' });
  push('a-completed', 'a'); push('b-completed', 'b'); push('memory', 'a', 'memory.pending');
  push('b-report', 'b', 'task.completed', { assistantReport: { taskMessageId: 'task', callbackMessageId: 'callback' } });
  await evaluate('fixture.waitFor(() => fixture.get().notifications.length === 4)');
  check('minimized current chat preserves its unread result', !notifications.find(item => item.id === 'a-completed').readAt);
  restore();
  await evaluate('fixture.waitFor(() => fixture.get().notifications.find(item => item.id === "a-completed")?.readAt)');
  await refresh();
  check('restoring the same chat acknowledges its result without sidebar selection', notifications.find(item => item.id === 'a-completed').readAt && overlay === '');
  check('returning clears taskbar attention while background chat, report and pending memory remain unread', notifications.filter(item => !item.readAt).length === 3);
  check('restoring the current conversation closes its native approval only', handles[0].closed && !handles[1].closed);
  await evaluate('window.notificationFixture.view("b")');
  check('switching the focused conversation retires its approval without another focus event', handles[1].closed);
  await evaluate('window.notificationFixture.view("a")');
  await evaluate('fixture.set({ page: "settings" })');
  push('a-next', 'a');
  await evaluate('fixture.waitFor(() => fixture.get().notifications.some(item => item.id === "a-next"))');
  check('settings does not acknowledge the retained chat', !notifications.find(item => item.id === 'a-next').readAt);
  await evaluate('fixture.set({ page: "chat", selectingSessionId: "b" })');
  check('pending transcript selection preserves unread results', !notifications.find(item => item.id === 'a-next').readAt);
  await evaluate('fixture.set({ selectingSessionId: undefined, activeSessionId: "b" })');
  await evaluate('fixture.waitFor(() => fixture.get().notifications.find(item => item.id === "b-completed")?.readAt)');
  check('loaded chat transition acknowledges ordinary results only', notifications.find(item => item.id === 'b-completed').readAt && !notifications.find(item => item.id === 'b-report').readAt && !notifications.find(item => item.id === 'a-next').readAt);
  await minimize(); restore();
  await evaluate('fixture.waitFor(() => fixture.get().notifications.find(item => item.id === "b-report")?.readAt)');
  check('assistant reports retain their existing focus acknowledgement behavior', notifications.find(item => item.id === 'b-report').readAt && !notifications.find(item => item.id === 'memory').readAt);
  notifications = [];
  await evaluate('fixture.get().refreshNotifications()');
  await refresh();
  check('empty inbox clears the overlay before the single-result case', overlay === '');
  await minimize();
  push('b-last', 'b');
  await evaluate('fixture.waitFor(() => fixture.get().unreadNotificationCount === 1)');
  await refresh();
  check('a minimized current chat exposes one unread taskbar result', overlay.startsWith('1 '));
  restore();
  await evaluate('fixture.waitFor(() => fixture.get().unreadNotificationCount === 0)');
  await refresh();
  check('restoring the current chat clears the last numeric overlay without sidebar selection', overlay === '');
  win.destroy(); finish(0);
}).catch(error => finish(1, error));
`);
const common = { bundle: true, absWorkingDir: desktop, logLevel: "silent", alias: {
  "@asterdesk/shared": join(desktop, "../../packages/shared/src/index.ts"),
} };
await build({ ...common, entryPoints: [join(root, "renderer.tsx")], outfile: join(root, "renderer.js"), platform: "browser", format: "esm", jsx: "automatic",
  plugins: [{ name: "notification-boundaries", setup(builder) {
    builder.onResolve({ filter: /(?:^|\/)stores\/app-store$/ }, () => ({ path: join(root, "store.ts") }));
    builder.onResolve({ filter: /(?:^|\/)lib\/api$/ }, () => ({ path: join(root, "api.ts") }));
  } }],
  nodePaths: [join(desktop, "node_modules")],
});
await build({ ...common, entryPoints: [join(root, "preload.ts")], outfile: join(root, "preload.cjs"), platform: "node", format: "cjs", external: ["electron"] });
await build({ ...common, entryPoints: [join(root, "main.ts")], outfile: join(root, "main.cjs"), platform: "node", format: "cjs", external: ["electron"] });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require("electron"), [join(root, "main.cjs")], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let logs = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs = (logs + data).slice(-10000); });
const watchdog = setTimeout(() => child.kill(), 45000);
const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
clearTimeout(watchdog);
writeFileSync(join(root, "electron.log"), logs);
console.log("artifacts:", root);
const result = JSON.parse(readFileSync(join(root, "result.json"), "utf8"));
console.log(JSON.stringify(result, null, 2));
assert.equal(code, 0, result.error || logs);
