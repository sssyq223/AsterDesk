import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { win32 } from "node:path";

function fixture({ platform = "win32", missingImage = false } = {}) {
  const overlays = [], reads = [];
  const window = { isDestroyed: () => false, setOverlayIcon: (...args) => overlays.push(args) };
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
  return { ...exports, state, window, overlays, reads,
    refresh: exports.createTaskbarBadgeRefresher({ getWindow: () => state.window, getHost: () => state.host }),
  };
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
  const completion = f.refresh();
  const markRead = f.refresh();
  assert.deepEqual(f.reads[0].args, ["notification.list", { unreadOnly: true, limit: 1 }]);
  f.reads[1].resolve({ unreadCount: 0 });
  await markRead;
  f.reads[0].resolve({ unreadCount: 1 });
  await completion;
  assert.deepEqual(f.overlays, [[null, ""]]);
});

test("a pending refresh cannot decorate a replaced window or use a replaced Host", async () => {
  for (const replacement of ["window", "host"]) {
    const f = fixture();
    const pending = f.refresh();
    f.state[replacement] = { ...f.state[replacement] };
    f.reads[0].resolve({ unreadCount: 1 });
    await pending;
    assert.deepEqual(f.overlays, [], replacement);
  }
});
