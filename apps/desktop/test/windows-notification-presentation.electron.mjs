// Isolated Windows native-image/taskbar integration. No production profile,
// shortcuts, model calls or OS notification banners are used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32", "Run this integration on Windows");
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "asterdesk-notification-presentation-"));
mkdirSync(join(root, "build"));
for (const resource of ["icon.ico", "notification-icon.png", "taskbar-badges.png"]) {
  copyFileSync(join(desktop, "build", resource), join(root, "build", resource));
}
const source = path => JSON.stringify(join(desktop, path).replaceAll("\\", "/"));
writeFileSync(join(root, "entry.ts"), `
import assert from 'node:assert/strict';
import { app, BrowserWindow, nativeImage } from 'electron';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC } from '@asterdesk/shared';
import { setTaskbarBadge, createTaskbarBadgeRefresher } from ${source("electron/main/taskbar-badge.ts")};
import { applicationIconPath, notificationHeaderIconPath } from ${source("electron/main/notification-branding.ts")};
import { registerNotificationIpc } from ${source("electron/main/ipc/notification-ipc.ts")};
const root = ${JSON.stringify(root)}, result = { checks: [] };
app.setPath('userData', join(root, 'profile'));
app.setPath('sessionData', join(root, 'profile'));
app.setAppUserModelId('net.aiuo.asterdesk.presentation-test.' + process.pid);
let finishing = false;
function finish(code, error) {
  if (finishing) return;
  finishing = true;
  if (error) result.error = String(error.stack || error);
  writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2));
  app.exit(code);
}
function check(name, value) { assert.ok(value, name); result.checks.push(name); }
process.on('uncaughtException', error => finish(1, error));
setTimeout(() => finish(1, Error('native presentation test timed out')), 15000).unref();
app.whenReady().then(async () => {
  const oldSvg = nativeImage.createFromDataURL('data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15" fill="red"/></svg>'));
  result.baselineSvgEmpty = oldSvg.isEmpty();
  const win = new BrowserWindow({ show: false });
  const overlays = [];
  let onOverlay;
  const target = { isDestroyed: () => win.isDestroyed(), isVisible: () => win.isVisible(), isMinimized: () => win.isMinimized(), isFocused: () => win.isFocused(), on: (...args) => win.on(...args), once: (...args) => win.once(...args), removeListener: (...args) => win.removeListener(...args), setOverlayIcon: (image, label) => {
    overlays.push({ image, label });
    win.setOverlayIcon(image, label);
    onOverlay?.(); onOverlay = undefined;
  } };
  const hashes = new Set();
  for (let count = 1; count <= 100; count++) {
    setTaskbarBadge(target, count);
    const image = overlays.at(-1)?.image;
    assert.ok(image && !image.isEmpty(), 'non-empty overlay for ' + count);
    assert.deepEqual(image.getSize(), { width: 32, height: 32 });
    const png = image.toPNG();
    assert.ok(!nativeImage.createFromBuffer(png).isEmpty());
    hashes.add(createHash('sha256').update(png).digest('hex'));
    if ([1, 10, 99, 100].includes(count)) writeFileSync(join(root, 'badge-' + count + '.png'), png);
  }
  check('all 100 numeric PNG cells decode, differ, and reach the native taskbar API', overlays.length === 100 && hashes.size === 100);
  check('application header branding resource resolves and decodes', !nativeImage.createFromPath(applicationIconPath()).isEmpty());
  const headerIcon = nativeImage.createFromPath(notificationHeaderIconPath());
  check('notification header uses a full-resolution dedicated PNG', !headerIcon.isEmpty() && headerIcon.getSize().width === 256 && headerIcon.getSize().height === 256);
  const packaged = JSON.parse(${JSON.stringify(readFileSync(join(desktop, "package.json"), "utf8"))});
  check('Windows packages include the badge sprite', packaged.build.win.extraResources.some(r => r.from === 'build/taskbar-badges.png' && r.to === 'taskbar-badges.png'));
  check('Windows packages include the notification header PNG', packaged.build.win.extraResources.some(r => r.from === 'build/notification-icon.png' && r.to === 'notification-icon.png'));
  let unreadCount = 1;
  const host = { call: async (method) => {
    if (method === 'notification.list') return { notifications: unreadCount ? [{ id: 'isolated-result' }] : [], unreadCount };
    assert.equal(method, 'notification.markRead'); unreadCount = 0; return { ok: true };
  } };
  const refresh = createTaskbarBadgeRefresher({ getWindow: () => target, getHost: () => host });
  await refresh.observe({ id: 'isolated-result' });
  check('completion unread count produces an actual native image', !overlays.at(-1).image.isEmpty());
  const handlers = new Map();
  registerNotificationIpc({ registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, getHost: () => host,
    setViewingSessionId: () => {}, refreshTaskbarBadge: refresh, showNativeNotification: async () => ({ shown: true }) });
  const cleared = new Promise(resolve => { onOverlay = resolve; });
  await handlers.get(IPC.invoke.notificationMarkRead)({ id: 'isolated-result' });
  await cleared;
  check('mark-read through notification IPC clears the native badge', overlays.at(-1).image === null);
  win.destroy(); finish(0);
}).catch(error => finish(1, error));
`);
await build({
  entryPoints: [join(root, "entry.ts")], outfile: join(root, "main.cjs"),
  absWorkingDir: desktop, bundle: true, platform: "node", format: "cjs", external: ["electron"],
  alias: { "@asterdesk/shared": join(desktop, "../../packages/shared/src/index.ts") },
  logLevel: "silent",
});
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require("electron"), [join(root, "main.cjs")], {
  env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
});
let logs = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs = (logs + data).slice(-8000); });
const watchdog = setTimeout(() => child.kill(), 25000);
const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
clearTimeout(watchdog);
writeFileSync(join(root, "electron.log"), logs);
console.log("artifacts:", root);
const result = JSON.parse(readFileSync(join(root, "result.json"), "utf8"));
console.log(JSON.stringify(result, null, 2));
assert.equal(code, 0, result.error || logs);
