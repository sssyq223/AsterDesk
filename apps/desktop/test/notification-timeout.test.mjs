import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";

// Execute the production IPC handler with only Electron and timer boundaries
// replaced. Tracking the module's retained set makes lifetime observable.
function fixture() {
  const instances = [], retained = [], timers = new Map(), handlers = new Map();
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor() { super(); instances.push(this); }
    show() {}
  }
  const source = stripTypeScriptTypes(readFileSync(new URL("../electron/main/ipc/notification-ipc.ts", import.meta.url), "utf8"))
    .replace(/import[\s\S]*?from\s+["'][^"']+["'];/g, "")
    .replace("export function registerNotificationIpc", "function registerNotificationIpc");
  const context = { SystemNotification: Notification,
    IPC: { invoke: new Proxy({}, { get: (_o, key) => key }), event: {} },
    shouldShowNativeNotification: () => true,
    Set: class extends Set { constructor(...args) { super(...args); retained.push(this); } },
    setTimeout: fn => { const id = timers.size + 1; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id), console: { warn() {} } };
  vm.runInNewContext(source + "\nthis.register = registerNotificationIpc;", context);
  context.register({ registrar: { handle: (id, fn) => handlers.set(id, fn) },
    getHost: () => null, getMainWindow: () => ({ isDestroyed: () => false, isVisible: () => true, isFocused: () => true }),
    getViewingSessionId: () => "s", setViewingSessionId() {}, sendToRenderer() {} });
  return { instances, retained: retained[0], timers,
    show: () => handlers.get("notificationShowNative")({ id: "n", sessionId: "s", title: "Fixture" }) };
}

test("native delivery timeout releases the retained instance and does not replay", async () => {
  const f = fixture(), pending = f.show();
  assert.equal(f.retained.size, 1);
  [...f.timers.values()][0]();
  assert.equal((await pending).reason, "delivery-timeout");
  assert.equal(f.retained.size, 0);
  f.instances[0].emit("show");
  assert.equal(f.instances.length, 1);
  assert.equal(f.retained.size, 0);
});

test("acknowledged notification stays alive for activation until native close", async () => {
  const f = fixture(), pending = f.show();
  f.instances[0].emit("show");
  assert.equal((await pending).shown, true);
  assert.equal(f.timers.size, 0);
  assert.equal(f.retained.size, 1);
  f.instances[0].emit("close");
  assert.equal(f.retained.size, 0);
});
