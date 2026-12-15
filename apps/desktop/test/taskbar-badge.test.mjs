import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { win32 } from "node:path";
import { EventEmitter } from "node:events";

function fixture({ platform = "win32", missingImage = false } = {}) {
  const overlays = [], reads = [], attended = [];
  const view = { focused: false, visible: true };
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFocused: () => view.focused,
    isVisible: () => view.visible, isMinimized: () => !view.visible,
    setOverlayIcon: (...args) => overlays.push(args),
  });
  const host = { call: (...args) => new Promise(resolve => reads.push({ args, resolve })) };
  const state = { window, host };
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL("../electron/main/taskbar-badge.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mocks = {
    electron: {
      app: { isPackaged: true, getAppPath: () => "C:\\app" },
      nativeImage: {
        createFromDataURL: () => ({ isEmpty: () => true }),
        createFromPath: () => ({ isEmpty: () => missingImage, crop: rect => ({ isEmpty: () => false, rect }) }),
      },
    },
    "node:path": win32,
  };
  new Function("require", "exports", "process", code)(name => {
    assert.ok(name in mocks, `Unexpected dependency: ${name}`);
    return mocks[name];
  }, exports, { platform, resourcesPath: "C:\\app\\resources" });
  const refresh = exports.createTaskbarBadgeRefresher({ getWindow: () => state.window, getHost: () => state.host, onFocus: () => attended.push(true) });
  return { ...exports, state, window, overlays, reads, view, refresh, attended };
}

test("unread counts produce usable taskbar images, including the 99+ cap", () => {
  const f = fixture();
  for (const count of [1, 2, 10, 99, 100, 200]) {
    f.setTaskbarBadge(f.window, count);
    const [image, description] = f.overlays.at(-1);
    assert.equal(image.isEmpty(), false, `${count}: Electron cannot display an empty SVG image`);
    assert.ok(description.includes(count > 99 ? "99+" : String(count)));
  }
});

test("missing raster resources are reported without disturbing the running chat", () => {
  const f = fixture({ missingImage: true });
  const errors = [];
  f.setTaskbarBadge(f.window, 1, reason => errors.push(reason));
  assert.deepEqual(f.overlays, []);
  assert.deepEqual(errors, ["badge-image-unavailable"]);
});

test("zero and invalid counts clear the overlay; other platforms do not touch it", () => {
  const f = fixture();
  for (const count of [0, -1, NaN, Infinity]) {
    f.setTaskbarBadge(f.window, count);
    assert.deepEqual(f.overlays.at(-1), [null, ""]);
  }
  const other = fixture({ platform: "darwin" });
  other.setTaskbarBadge(other.window, 1);
  assert.equal(other.overlays.length, 0);
});

test("completion then mark-read keeps the newest unread count when reads finish out of order", async () => {
  const f = fixture();
  const completion = f.refresh.observe({ id: "new", readAt: undefined });
  const markRead = f.refresh();
  assert.deepEqual(f.reads[0].args, ["notification.list", { unreadOnly: true, limit: 200 }]);
  f.reads[1].resolve({ notifications: [], unreadCount: 0 });
  await markRead;
  f.reads[0].resolve({ notifications: [{ id: "new" }], unreadCount: 1 });
  await completion;
  assert.deepEqual(f.overlays.at(-1), [null, ""]);
});

test("a pending refresh cannot decorate a replaced window or use a replaced Host", async () => {
  for (const replacement of ["window", "host"]) {
    const f = fixture();
    const pending = f.refresh.observe({ id: "new" });
    const countBeforeReplacement = f.overlays.length;
    f.state[replacement] = { ...f.state[replacement] };
    f.reads[0].resolve({ notifications: [{ id: "new" }], unreadCount: 1 });
    await pending;
    assert.equal(f.overlays.length, countBeforeReplacement, replacement);
  }
});

test("returning to the app clears attention without reading five historical inbox records", async () => {
  const f = fixture();
  const pending = f.refresh.observe({ id: "new" });
  f.view.focused = true;
  f.window.emit("focus");
  assert.deepEqual(f.overlays.at(-1), [null, ""]);
  f.reads[0].resolve({ notifications: [{ id: "new" }, { id: "old-1" }, { id: "old-2" }, { id: "old-3" }, { id: "old-4" }], unreadCount: 5 });
  await pending;
  f.view.focused = false;
  await f.refresh();
  assert.deepEqual(f.overlays.at(-1), [null, ""], "old unread records never repaint attended attention");
  assert.ok(f.reads.every(read => read.args[0] === "notification.list"), "no mark-all-read or destructive inbox mutation");
});

test("only fresh background deliveries count; foreground deliveries and historical totals do not", async () => {
  const f = fixture();
  f.view.focused = true;
  await f.refresh.observe({ id: "foreground" });
  assert.deepEqual(f.overlays.at(-1), [null, ""]);
  f.view.focused = false;
  const pending = f.refresh.observe({ id: "background" });
  f.reads[0].resolve({ notifications: [{ id: "background" }, { id: "old" }], unreadCount: 2 });
  await pending;
  assert.match(f.overlays.at(-1)[1], /^1 /);
  const replay = f.refresh.observe({ id: "background" });
  f.reads[1].resolve({ notifications: [{ id: "background" }, { id: "old" }], unreadCount: 2 });
  await replay;
  assert.match(f.overlays.at(-1)[1], /^1 /);
});

test("window lifecycle listeners detach on close", { timeout: 1000 }, async () => {
  const f = fixture();
  await f.refresh();
  assert.equal(f.window.listenerCount("focus"), 1);
  f.window.emit("closed");
  assert.equal(f.window.listenerCount("focus"), 0);
});

test("a focused view update reconciles interactive prompts without another native focus event", async () => {
  const f = fixture();
  f.view.focused = true;
  await f.refresh();
  assert.equal(f.attended.length, 1);
  await f.refresh();
  assert.equal(f.attended.length, 2);
});

test("replaying a previously attended completion does not restore taskbar attention", async () => {
  const f = fixture();
  const first = f.refresh.observe({ id: "done" });
  f.reads[0].resolve({ notifications: [{ id: "done" }] });
  await first;
  f.view.focused = true;
  f.window.emit("focus");
  f.view.focused = false;
  const replay = f.refresh.observe({ id: "done" });
  if (f.reads.length > 1) f.reads[1].resolve({ notifications: [{ id: "done" }] });
  await replay;
  assert.deepEqual(f.overlays.at(-1), [null, ""]);
});


test("sidebar-only assistant replies do not request taskbar attention",async()=>{
 const f=fixture();await f.refresh.observe({id:"assistant-reply",assistantReply:true});
 assert.deepEqual(f.overlays,[]);assert.deepEqual(f.reads,[]);
});
