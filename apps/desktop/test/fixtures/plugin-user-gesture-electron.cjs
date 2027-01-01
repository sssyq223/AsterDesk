const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const directory = process.argv[2];
app.setPath("userData", join(directory, "profile"));
app.on("window-all-closed", () => {});
const checks = [], waiting = new Map(), received = new Map();
let window;
function record(event, channel, payload, metadata) {
  if (channel !== "probe") return;
  assert.equal(event.sender, window.webContents);
  assert.equal(event.senderFrame, event.sender.mainFrame);
  const value = { ...payload, metadata };
  received.set(payload.case, value);
  waiting.get(payload.case)?.(value);
  return value;
}
function next(name) {
  if (received.has(name)) return Promise.resolve(received.get(name));
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Missing IPC probe ${name}`)), 5000);
    waiting.set(name, value => { clearTimeout(timeout); waiting.delete(name); resolve(value); });
  });
}

(async () => {
  await app.whenReady();
  ipcMain.handle("pi-plugin-panel-invoke", record);
  ipcMain.on("pi-plugin-panel-bridge", (event, ...args) => { event.returnValue = record(event, ...args); });
  window = new BrowserWindow({ show: false, width: 720, height: 480, webPreferences: {
    preload: join(directory, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false,
    offscreen: true, backgroundThrottling: false, additionalArguments: ["--pi-plugin-panel-widget=1"],
  } });
  await window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
    <style>button{position:absolute;left:40px;top:40px;width:180px;height:60px}</style>
    <form id="form"><button id="action" type="button">Open</button></form>
    <script>
    const form = document.querySelector('#form'), button = document.querySelector('#action');
    form.addEventListener('submit', event => { event.preventDefault(); pluginBridge.invoke('probe', {case:'submit',trusted:event.isTrusted}); });
    button.addEventListener('click', event => {
      const name = event.isTrusted ? 'click' : 'synthetic';
      pluginBridge.invoke('probe', {case:name,trusted:event.isTrusted});
      if (event.isTrusted) {
        pluginBridge.send('probe', {case:'legacy',trusted:event.isTrusted});
        setTimeout(() => pluginBridge.invoke('probe', {case:'timer'}), 0);
      }
    });
    button.addEventListener('keydown', event => pluginBridge.invoke('probe', {case:'key',trusted:event.isTrusted}));
    </script>`));
  const preferences = window.webContents.getLastWebPreferences();
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(await window.webContents.executeJavaScript("typeof require"), "undefined");
  checks.push("actual contextBridge in sandboxed isolated renderer without Node");

  const submitted = next("submit");
  await window.webContents.executeJavaScript("document.querySelector('#form').requestSubmit()");
  const submit = await submitted;
  assert.equal(submit.trusted, true, "requestSubmit must reproduce the trusted-submit bypass");
  assert.equal(submit.metadata.userGesture, false, "trusted submit alone cannot activate");
  checks.push("browser-generated trusted requestSubmit cannot activate");

  const background = await window.webContents.executeJavaScript("pluginBridge.invoke('probe', {case:'background',userGesture:true})");
  assert.equal(background.metadata.userGesture, false);
  checks.push("background payload cannot supply authority");
  const synthetic = next("synthetic");
  await window.webContents.executeJavaScript("document.querySelector('#action').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
  assert.equal((await synthetic).metadata.userGesture, false);
  checks.push("dispatchEvent click cannot activate");

  const clicked = next("click"), legacy = next("legacy"), timer = next("timer");
  for (const type of ["mouseDown", "mouseUp"]) window.webContents.sendInputEvent({ type, button: "left", clickCount: 1, x: 100, y: 70 });
  assert.equal((await clicked).trusted, true);
  assert.equal((await clicked).metadata.userGesture, true);
  checks.push("real mouse input activates asynchronous bridge");
  assert.equal((await legacy).metadata.userGesture, true);
  checks.push("real mouse input activates legacy bridge");
  assert.equal((await timer).metadata.userGesture, false);
  checks.push("next-task callback loses renderer authority");

  await window.webContents.executeJavaScript("document.querySelector('#action').focus()");
  const keyed = next("key");
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "A" });
  const key = await keyed;
  assert.equal(key.trusted, true);
  assert.equal(key.metadata.userGesture, true);
  checks.push("real keyboard input activates the bridge");
  writeFileSync(join(directory, "result.json"), JSON.stringify({ checks }));
})().catch(error => {
  writeFileSync(join(directory, "result.json"), JSON.stringify({ checks, error: error.stack }));
}).finally(() => { window?.destroy(); app.exit(); });
