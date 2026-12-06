import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";

// Execute the Main-owned delivery service with native and timer boundaries
// replaced. Track native-handle ownership without assuming a Set or Map layout.
function fixture() {
  const instances = [], retained = new Set(), timers = new Map();
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor() { super(); instances.push(this); }
    show() {}
  }
  const source = stripTypeScriptTypes(readFileSync(new URL("../electron/main/native-notification-delivery.ts", import.meta.url), "utf8"))
    .replace("export function createNativeNotificationDelivery", "function createNativeNotificationDelivery");
  const context = {
    Set: class extends Set {
      add(value) { if (value instanceof Notification) retained.add(value); return super.add(value); }
      delete(value) { retained.delete(value); return super.delete(value); }
    },
    Map: class extends Map {
      set(key, value) { if (key instanceof Notification) retained.add(key); return super.set(key, value); }
      delete(key) { retained.delete(key); return super.delete(key); }
    },
    setTimeout: fn => { const id = timers.size + 1; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id), console: { warn() {} } };
  vm.runInNewContext(source + "\nthis.create = createNativeNotificationDelivery;", context);
  const delivery = context.create({ supported: () => true, allowed: () => true,
    create: () => new Notification(), activate() {}, log() {} });
  return { instances, retained, timers,
    show: () => delivery.show({ id: "n", sessionId: "s", kind: "task", title: "Fixture", body: "" }) };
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
