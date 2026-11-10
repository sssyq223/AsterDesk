import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DevPluginWatcher } from "../electron/main/plugin-watcher.ts";

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plugin-watch-"));
  writeFileSync(join(dir, "main.js"), "original");
  const calls = [];
  let event;
  const watcher = new DevPluginWatcher({ debounceMs: 10,
    watch(_dir, listener) { event = listener; return { close() {} }; },
    reload: async id => { calls.push(id); await options.reload?.(); },
    isBusy: options.isBusy,
  });
  watcher.add("test", dir);
  t.after(() => {
    watcher.disposeAll();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, calls, watcher, event: path => event(path) };
}

test("metadata, identical content and generated files never reload source", async t => {
  const f = fixture(t);
  utimesSync(join(f.dir, "main.js"), new Date(), new Date());
  f.event("main.js");
  await delay(40);
  writeFileSync(join(f.dir, "main.js"), "original");
  f.event("main.js");
  mkdirSync(join(f.dir, ".native-cache"));
  writeFileSync(join(f.dir, ".native-cache", "helper.dll"), "cache");
  writeFileSync(join(f.dir, "runtime.log"), "runtime output");
  f.event(".native-cache/helper.dll");
  f.event("runtime.log");
  await delay(40);
  assert.deepEqual(f.calls, []);
  writeFileSync(join(f.dir, "main.js"), "changed");
  f.event("main.js");
  f.event("main.js");
  await delay(40);
  assert.deepEqual(f.calls, ["test"]);
});

test("changed source waits for pending RPCs, and teardown cancels deferred reload", async t => {
  let busy = true;
  const f = fixture(t, { isBusy: () => busy });
  writeFileSync(join(f.dir, "main.js"), "changed");
  f.event("main.js");
  await delay(50);
  assert.deepEqual(f.calls, []);
  busy = false;
  await delay(40);
  assert.deepEqual(f.calls, ["test"]);
  busy = true;
  writeFileSync(join(f.dir, "main.js"), "another change");
  f.event("main.js");
  await delay(20);
  f.watcher.remove("test");
  busy = false;
  await delay(40);
  assert.deepEqual(f.calls, ["test"]);
});

test("edits during a reload are coalesced and processed after it settles", async t => {
  let release;
  let count = 0;
  const f = fixture(t, { reload: () => ++count === 1 ? new Promise(r => { release = r; }) : undefined });
  writeFileSync(join(f.dir, "main.js"), "first");
  f.event("main.js");
  await delay(40);
  assert.equal(f.calls.length, 1);
  writeFileSync(join(f.dir, "main.js"), "second");
  f.event("main.js");
  await delay(40);
  assert.equal(f.calls.length, 1);
  release();
  await delay(40);
  assert.equal(f.calls.length, 2);
});
