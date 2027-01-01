const { app, BrowserWindow, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { pathToFileURL } = require("node:url");

const [bundle, directory] = process.argv.slice(2);
for (const [name, child] of [["userData", "profile"], ["sessionData", "session"], ["crashDumps", "crashes"], ["logs", "logs"]]) {
  const target = path.join(directory, child);
  fs.mkdirSync(target, { recursive: true });
  app.setPath(name, target);
}
app.setName("AsterDesk isolated editing smoke");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("force-device-scale-factor", "1");
// The preview is disposed before containers are created; keep this test alive.
app.on("window-all-closed", () => {});
app.commandLine.appendSwitch("force-color-profile", "srgb");
const result = {
  electron: process.versions.electron, platform: process.platform, checks: [],
  scope: "Production surfaces; fixture appearance-state and Main capture authorization/viewport callbacks; native guest uses offscreen composition in hidden containers; no desktop bootstrap or IPC bridge",
};
const shown = [];
const remoteRequests = [];
const windows = new Set();
let surface;
let api;
let finishing = false;
app.on("browser-window-created", (_event, window) => {
  windows.add(window);
  window.on("show", () => { shown.push(window.id); window.hide(); });
});
app.on("session-created", session => {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.webRequest.onBeforeRequest((details, callback) => {
    const local = /^(file:|data:|about:)/.test(details.url);
    if (!local) remoteRequests.push(details.url.split(":")[0]);
    callback({ cancel: !local });
  });
});

function decode(dataUrl) {
  assert.match(dataUrl, /^data:image\/png;base64,/);
  const bytes = Buffer.from(dataUrl.split(",")[1], "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const image = nativeImage.createFromBuffer(bytes);
  assert.equal(image.isEmpty(), false);
  return { bytes, image };
}
function pixel(image, x, y) {
  const { width } = image.getSize();
  return [...image.toBitmap().subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
}
function hiddenWindow(backgroundColor) {
  return new BrowserWindow({
    show: false, skipTaskbar: true, focusable: false, width: 400, height: 300, backgroundColor,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      partition: `editing-container-${randomUUID()}` },
  });
}
async function finish(code) {
  if (finishing) return;
  finishing = true;
  clearTimeout(watchdog);
  try {
    surface?.destroy();
    api?.releaseThemePreview("fixture.editing");
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    assert.deepEqual(shown, [], "No BrowserWindow may become visible");
    assert.deepEqual(remoteRequests, [], "Synthetic fixture must not request network resources");
  } catch (error) { result.error ??= error.stack; code = 1; }
  result.shownWindows = shown.length;
  result.remoteRequests = remoteRequests.length;
  fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(result, null, 2));
  app.exit(code);
}
const watchdog = setTimeout(() => { result.error = "Electron editing fixture timed out"; void finish(1); }, 40000);

app.whenReady().then(async () => {
  api = require(bundle);
  const owner = "fixture.editing";
  const marker = "plugin:fixture.editing:scoped";
  const css = `:root[data-plugin-theme="${marker}"]{--ds-bg-primary:#123456;--ds-bg-sidebar:#234567;--ds-accent:#456789;}
:root[data-plugin-theme="${marker}"] [data-component="button"]{background-color:var(--ds-accent);color:#f0e0d0;}`;
  const request = { scene: "shell", base: "dark", width: 960, height: 800, css };
  const preview = await api.previewTheme(owner, { ...request, action: "render" }, []);
  const previewWindow = [...windows].find(window => !window.isDestroyed());
  assert.ok(previewWindow);
  assert.equal(previewWindow.isVisible(), false);
  const preferences = previewWindow.webContents.getLastWebPreferences();
  assert.ok(!preferences.preload, "Synthetic preview must not load an app preload");
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.deepEqual(await previewWindow.webContents.executeJavaScript(`({
    marker:document.documentElement.dataset.pluginTheme,
    base:document.documentElement.dataset.theme,
    token:getComputedStyle(document.documentElement).getPropertyValue('--ds-bg-primary').trim(),
    require:typeof require,process:typeof process,pi:typeof pi,asterdesk:typeof asterdesk
  })`), { marker, base: "dark", token: "#123456", require: "undefined", process: "undefined", pi: "undefined", asterdesk: "undefined" });
  result.checks.push("preview: scoped plugin marker, semantic CSS token and sandbox without app preload");

  const inspect = await api.previewTheme(owner, { ...request, action: "inspect", component: "button" }, []);
  assert.equal(inspect.component.id, "button");
  assert.equal(inspect.component.styles.backgroundColor, "rgb(69, 103, 137)");
  const { rect } = inspect.component;
  assert.ok(rect.width > 0 && rect.height > 0);
  const hit = await api.previewTheme(owner, { ...request, action: "hitTest", x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, []);
  assert.equal(hit.component.id, "button");
  result.checks.push("preview: inspect computed styles and hitTest actual component geometry");

  const rendered = decode(preview.image);
  assert.deepEqual(rendered.image.getSize(), { width: 960, height: 800 });
  assert.deepEqual(pixel(rendered.image, 10, 780), [103, 69, 35, 255]);
  assert.deepEqual(pixel(rendered.image, 950, 10), [86, 52, 18, 255]);
  fs.writeFileSync(path.join(directory, "preview.png"), rendered.bytes);
  result.checks.push("preview: nonempty PNG at requested size with exact scoped theme pixels");
  assert.deepEqual(await api.previewTheme(owner, { action: "dispose" }, []), { ok: true });
  assert.equal(previewWindow.isDestroyed(), true);
  api.releaseThemePreview(owner);
  result.checks.push("preview: dispose destroys native window; release is idempotent");

  const first = hiddenWindow("#ff00ff");
  const second = hiddenWindow("#00ffff");
  api.workPanelSurfaces.setWindow(first);
  surface = api.workPanelSurfaces.create({
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true,
    partition: `editing-guest-${randomUUID()}`,
    // Hidden Windows native views have no display surface; offscreen composes
    // this actual guest without showing either of its native parent windows.
  }, "plugin", "native");
  assert.ok(surface instanceof api.WorkPanelSurface);
  surface.setBounds({ x: 0, y: 0, width: 320, height: 240 });
  surface.setVisible(true);
  const contents = await surface.ready;
  contents.setZoomFactor(1);
  const file = path.join(directory, "synthetic-editor.html");
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; frame-src about:; form-action 'none'">
<style>html,body{margin:0;background:#223344}#a,#b,#c{position:absolute;width:120px;height:100px}#a{left:0;top:0;background:#e03050}#b{left:120px;top:0;background:#20c070}#c{left:0;top:100px;background:#3050e0}form{position:absolute;top:205px;left:5px}iframe{position:absolute;left:300px;top:200px;width:1px;height:1px;border:0}</style>
<div id="a"></div><div id="b"></div><div id="c"></div><form><input id="draft" aria-label="Unsaved draft"></form>`);
  await contents.loadURL(pathToFileURL(file).href);
  const documentToken = randomUUID();
  await contents.executeJavaScript(`window.editorState={token:${JSON.stringify(documentToken)},input:document.querySelector('#draft'),edits:0};
    editorState.input.addEventListener('input',()=>editorState.edits++);editorState.input.focus();`);
  await contents.insertText("unsaved synthetic draft");
  assert.equal(await contents.executeJavaScript("document.querySelector('#draft').value"), "unsaved synthetic draft");
  let navigations = 0;
  contents.on("did-start-navigation", (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) navigations++; });
  const id = contents.id;
  const state = () => contents.executeJavaScript(`({token:editorState.token,value:editorState.input.value,sameInput:editorState.input===document.querySelector('#draft'),edits:editorState.edits})`);
  const before = await state();
  assert.ok(before.edits > 0);
  assert.ok(first.contentView.children.includes(surface.native));
  surface.moveToWindow(second);
  assert.ok(!first.contentView.children.includes(surface.native));
  assert.ok(second.contentView.children.includes(surface.native));
  assert.equal(surface.webContents.id, id);
  assert.deepEqual(await state(), before);
  surface.moveToWindow(null);
  assert.ok(first.contentView.children.includes(surface.native));
  assert.ok(!second.contentView.children.includes(surface.native));
  assert.equal(surface.webContents.id, id);
  assert.deepEqual(await state(), before);
  assert.equal(navigations, 0);
  assert.equal(first.isVisible(), false);
  assert.equal(second.isVisible(), false);
  result.checks.push("native: same WebContents, document, unsaved form and listener state survive hidden-window detach/dock");

  // Real child WebFrameMain, but no page script, server or preload is needed.
  result.stage = "create inert child frame";
  await contents.executeJavaScript(`new Promise(resolve=>{const frame=document.createElement('iframe');frame.onload=()=>resolve(true);frame.src='about:blank';document.body.append(frame)})`);
  // Hidden native containers may suspend rAF; capturePage drives their compositor.
  result.stage = "capture guest pixels";
  const subframe = contents.mainFrame.frames.find(frame => frame.url === "about:blank");
  assert.ok(subframe, "Expected actual inert child frame");
  let eligible = true;
  let authorized = true;
  const viewport = () => eligible && surface.visible ? { width: surface.bounds.width, height: surface.bounds.height } : null;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const region = { x: 60, y: 35, width: 140, height: 90 };
  const captured = await api.capturePanelRegion(event, region, viewport, () => authorized, 1000);
  assert.equal(captured.source, "live");
  assert.equal(captured.width, region.width);
  assert.equal(captured.height, region.height);
  const crop = decode(captured.dataUrl);
  assert.deepEqual(crop.image.getSize(), { width: region.width, height: region.height });
  const full = await contents.capturePage({ x: 0, y: 0, width: 320, height: 240 }, { stayHidden: true });
  assert.deepEqual(crop.image.toBitmap(), full.crop(region).toBitmap());
  assert.deepEqual(pixel(crop.image, 5, 5), [80, 48, 224, 255]);
  assert.deepEqual(pixel(crop.image, 100, 5), [112, 192, 32, 255]);
  fs.writeFileSync(path.join(directory, "guest-crop.png"), crop.bytes);
  result.checks.push("capture: real guest crop has exact requested size and matches guest reference bitmap, not container pixels");

  await assert.rejects(api.capturePanelRegion({ sender: contents, senderFrame: subframe }, region, viewport, () => authorized, 2000), /invalid capture sender/);
  result.checks.push("capture: actual child frame denied");
  authorized = false;
  await assert.rejects(api.capturePanelRegion(event, region, viewport, () => authorized, 2000), /invalid capture sender/);
  authorized = true;
  eligible = false;
  await assert.rejects(api.capturePanelRegion(event, region, viewport, () => authorized, 2000), /capture surface not visible/);
  eligible = true;
  result.checks.push("capture: revoked authorization and hidden/ineligible viewport callbacks denied");
  let viewportReads = 0;
  await assert.rejects(api.capturePanelRegion(event, region, () => ++viewportReads === 1 ? viewport() : null, () => authorized, 2000), /capture surface not visible/);
  assert.equal(viewportReads, 2);
  result.checks.push("capture: visibility revoked across actual asynchronous capture discards pixels");

  const destroyed = once(contents, "destroyed");
  surface.destroy();
  assert.equal(surface.disposed, true);
  assert.ok(!first.contentView.children.includes(surface.native));
  await destroyed;
  assert.equal(contents.isDestroyed(), true);
  assert.deepEqual(shown, []);
  delete result.stage;
  result.checks.push("cleanup: native guest destroyed, containers and preview never shown");
  await finish(0);
}).catch(error => { result.error = error.stack; void finish(1); });
