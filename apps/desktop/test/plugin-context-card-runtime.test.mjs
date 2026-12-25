import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const pluginId = "demo.context-cards";
const input = { id: "tasks", sessionId: "local-1", locale: "en" };
const action = { ...input, action: "inspect", itemId: "one" };

function fixture(t, source, services = {}) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "card-runtime-"));
  const permissions = ["ui.contextCards"];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id: pluginId, name: pluginId, version: "1.0.0", main: "main.cjs", permissions,
    contributes: { contextCards: [{ id: "tasks", title: "Tasks", onAction: "open" }] },
  }));
  writeFileSync(join(dir, "main.cjs"), source);
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return {
        postMessage: message => child.connected && child.send(message),
        onMessage: handler => child.on("message", handler),
        onExit: handler => child.on("exit", handler),
        kill: () => child.kill(),
      };
    },
    ...services,
  });
  t.after(async () => {
    await runtime.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  async function load(grants = permissions) {
    await runtime.loadFromPath(dir, grants);
    return runtime.getLoaded(pluginId);
  }
  return { runtime, load };
}

test("card reads, clicks and refresh use only declared data and never grant session access", async t => {
  const refreshes = [];
  const { runtime, load } = fixture(t, `
    exports.onContextCardItems = async input => {
      const code = await pi.session.getActive().then(() => 'unexpected', e => e.code);
      return [{ id: 'one', title: code, detail: JSON.stringify(input), onSelect: 'inspect' }];
    };
    exports.onContextCardAction = async input => {
      await pi.ui.showToast(JSON.stringify(input));
      await pi.ui.refreshContextCard(input.id, input.sessionId);
      return { private: 'ignored' };
    };
  `, { refreshContextCard: (...args) => refreshes.push(args) });
  const loaded = await load();
  const privateFields = { projectPath: "/private", transcript: ["private"], invocationId: "other" };
  const [row] = await runtime.callContextCard(loaded, { ...input, ...privateFields });
  assert.deepEqual(JSON.parse(row.detail), input);
  assert.equal(row.title, "PERMISSION_DENIED");
  assert.equal(await runtime.callContextCard(loaded, { ...action, ...privateFields }), null);
  assert.deepEqual(runtime.drainToasts().map(JSON.parse), [action]);
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0][0], loaded);
  assert.deepEqual(refreshes[0].slice(1), [input.id, input.sessionId]);
  assert.throws(() => runtime.callContextCard(loaded, { ...input, id: "missing" }), { code: "INVALID_ARGUMENT" });
});

test("only the ready, current and granted child can read, act or refresh", async t => {
  const refreshes = [];
  const { runtime, load } = fixture(t, `
    const refresh = () => pi.ui.refreshContextCard('tasks', 'local-1').catch(e => pi.ui.showToast(e.code));
    exports.onLoad = refresh;
    exports.onUnload = refresh;
    exports.onPanelInvoke = refresh;
    exports.onContextCardItems = () => [];
  `, { refreshContextCard: () => refreshes.push(true) });
  const first = await load();
  assert.equal(typeof first.runtimeId, "string");
  assert.ok(first.runtimeId);
  const id = first.runtimeId;
  assert.deepEqual(await runtime.callContextCard(first, input), []);
  assert.equal(first.runtimeId, id);
  const next = await load([]);
  assert.notEqual(next.runtimeId, id);
  await runtime.invokePanelBridge(pluginId, "probe", {});
  for (const owner of [first, next]) {
    for (const request of [input, action]) {
      assert.throws(() => runtime.callContextCard(owner, request), { code: "PERMISSION_DENIED" });
    }
  }
  assert.deepEqual(refreshes, []);
  assert.deepEqual(runtime.drainToasts(), Array(4).fill("PERMISSION_DENIED"));
});

test("bad rows, missing hooks and private errors fail closed without panel fallback", async t => {
  const { runtime, load } = fixture(t, `
    exports.onPanelInvoke = () => [];
    exports.onContextCardItems = ({ sessionId }) => {
      if (sessionId === 'throw') throw new Error('private path');
      if (sessionId === 'extra') return [{ id: 'one', title: 'Task', command: 'run' }];
      if (sessionId === 'large') return Array.from({ length: 101 }, (_, i) => ({ id: String(i), title: 'Task' }));
      return [];
    };
  `);
  const loaded = await load();
  for (const sessionId of ["throw", "extra", "large"]) {
    await assert.rejects(runtime.callContextCard(loaded, { ...input, sessionId }), { message: "Context card hook failed" });
  }
  await assert.rejects(runtime.callContextCard(loaded, action), /Context card hook/);
  assert.deepEqual(await runtime.callContextCard(loaded, input), []);
});

test("aborts and deadlines cancel only their own reads, and unloading revokes pending calls", { timeout: 10000 }, async t => {
  let started;
  const { runtime, load } = fixture(t, `
    const cancelled = [];
    exports.onContextCardItems = ({ sessionId }, { signal }) => {
      if (sessionId === 'check') return cancelled.map(id => ({ id, title: id }));
      signal.addEventListener('abort', () => cancelled.push(sessionId), { once: true });
      void pi.ui.showToast('started');
      return new Promise(() => {});
    };
    exports.onContextCardAction = () => new Promise(() => {});
  `, { showToast: () => started() });
  const loaded = await load();
  const controller = new AbortController();
  const begin = async (sessionId, signal, expected) => {
    const ready = new Promise(resolve => { started = resolve; });
    const work = runtime.callContextCard(loaded, { ...input, sessionId }, signal);
    const done = assert.rejects(work, expected);
    await ready;
    return { done };
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const cancelled = await begin("cancel", controller.signal, /private reason/);
    const timeout = await begin("timeout", undefined, { code: "TIMEOUT" });
    controller.abort(new Error("private reason"));
    await cancelled.done;
    await assert.rejects(runtime.callContextCard(loaded, input, controller.signal), /private reason/);
    const check = async () => (await runtime.callContextCard(loaded, { ...input, sessionId: "check" })).map(row => row.id);
    assert.deepEqual(await check(), ["cancel"]);
    const actionTimeout = assert.rejects(runtime.callContextCard(loaded, action), { code: "TIMEOUT" });
    t.mock.timers.tick(1200);
    await timeout.done;
    assert.deepEqual(await check(), ["cancel", "timeout"]);
    t.mock.timers.tick(1800);
    await actionTimeout;
  } finally {
    t.mock.timers.reset();
  }
  const pending = await begin("unload", undefined, { code: "PLUGIN_UNLOADED" });
  await runtime.unload(pluginId);
  await pending.done;
});
