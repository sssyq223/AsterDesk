import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { build } = require(require.resolve("esbuild", { paths: [dirname(require.resolve("vite"))] }));
const root = fileURLToPath(new URL("../", import.meta.url));

test("real Electron settings and chat windows retain distinct ownership and cleanup", {
  timeout: 60000,
  skip: process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "settings-window-"));
  try {
    mkdirSync(join(dir, "main"));
    mkdirSync(join(dir, "preload"));
    copyFileSync(join(root, "out/preload/plugin-panel.js"), join(dir, "preload/plugin-panel.js"));
    const entry = join(dir, "entry.js"), result = join(dir, "result.json");
    writeFileSync(join(dir, "page.html"), "<!doctype html><body><textarea id='draft'>unsaved</textarea></body>");
    writeFileSync(entry, `
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { PluginPanelHost } from ${JSON.stringify(join(root, "electron/main/plugin-panel-host.ts"))};
(async () => {
const checks = [];
app.setPath('userData', ${JSON.stringify(join(dir, "profile"))});
app.on('window-all-closed', () => {});
await app.whenReady();
const host = new PluginPanelHost(async (pluginId, channel) => ({pluginId, channel}));
const request = {pluginId:'fixture.settings',title:'Chat',locale:'en',theme:'light',width:320,height:460,
  shape:'widget',htmlPath:${JSON.stringify(join(dir, "page.html"))}};
const find = title => BrowserWindow.getAllWindows().find(w => w.getTitle() === title);
try {
  const settingsRequest = {...request,surface:'settings',shape:'panel',title:'Settings',width:900,height:720};
  await host.open(settingsRequest);
  const settings = find('Settings');
  await settings.webContents.executeJavaScript("document.querySelector('#draft').focus()");
  const passive = {...request,focus:false,alwaysOnTop:true};
  let activated = false;
  app.on('browser-window-focus', (_, win) => { if (win.getTitle() === 'Chat') activated = true; });
  await host.open(passive);
  const chat = find('Chat');
  assert.equal(chat.isVisible(),true,'first passive open must show the widget');
  await host.open(passive);
  chat.hide();
  await host.open(passive);
  assert.equal(chat.isVisible(),true,'hidden widget should reappear');
  assert.equal(activated,false,'passive widget activated during typing');
  assert.equal(await settings.webContents.executeJavaScript("document.hasFocus() && document.activeElement.id === 'draft'"),true,'draft lost focus');
  await host.open(request);
  assert.equal(chat.isFocused(),true,'manual open should activate');
  checks.push('passive widget opens preserve typing and a manual open activates the widget');
  assert.notEqual(chat.id,settings.id);
  assert.equal(settings.isResizable(),true);
  assert.equal(settings.webContents.getLastWebPreferences().sandbox,true);
  assert.equal(settings.webContents.getLastWebPreferences().nodeIntegration,false);
  assert.equal(settings.webContents.session,chat.webContents.session);
  assert.deepEqual(await settings.webContents.executeJavaScript("pluginBridge.invoke('fixture.echo')"),
    {pluginId:'fixture.settings',channel:'fixture.echo'});
  checks.push('real preload bridge resolves settings to its plugin with sandbox and existing partition');
  await settings.webContents.executeJavaScript("document.querySelector('#draft').value='settings draft'");
  await Promise.all([host.open(settingsRequest),host.open(settingsRequest)]);
  assert.equal(BrowserWindow.getAllWindows().length,2);
  assert.equal(await settings.webContents.executeJavaScript("document.querySelector('#draft').value"),'settings draft');
  checks.push('reopening focuses one settings window and preserves its draft');
  await new Promise(resolve => { settings.once('closed', resolve); settings.close(); });
  assert.equal(chat.isDestroyed(),false);
  assert.equal(await chat.webContents.executeJavaScript("document.querySelector('#draft').value"),'unsaved');
  await host.open(settingsRequest);
  await find('Settings').webContents.executeJavaScript("window.onbeforeunload = () => false; true");
  await host.close(request.pluginId,'panel');
  assert.equal(find('Settings').isDestroyed(),false);
  assert.equal(chat.isDestroyed(),true);
  await host.close(request.pluginId);
  assert.equal(BrowserWindow.getAllWindows().length,0);
  checks.push('settings close leaves chat intact; panel-only close leaves settings; unload closes both');
  await assert.rejects(host.open({...settingsRequest,htmlPath:${JSON.stringify(join(dir, "missing.html"))}}));
  assert.equal(BrowserWindow.getAllWindows().length,0);
  await host.open(settingsRequest);
  await host.closeAll();
  assert.equal(BrowserWindow.getAllWindows().length,0);
  checks.push('failed load destroys its window and subsequent reopen and shutdown work');
  writeFileSync(${JSON.stringify(result)},JSON.stringify({checks}));
} catch(error) {
  writeFileSync(${JSON.stringify(result)},JSON.stringify({checks,error:error.stack}));
} finally { await host.closeAll(); app.exit(); }
})().catch(error=>{console.error(error);app.exit(1)});
`);
    await build({ entryPoints: [entry], outfile: join(dir, "main/index.cjs"), bundle: true,
      platform: "node", format: "cjs", external: ["electron"],
    });
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    execFileSync(require("electron"), [join(dir, "main/index.cjs"), "--no-sandbox", "--disable-gpu"],
      { env, timeout: 45000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const report = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(report.error, undefined, JSON.stringify(report));
    assert.equal(report.checks.length, 5);
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
