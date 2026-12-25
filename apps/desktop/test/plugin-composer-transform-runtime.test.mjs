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
const pluginId = "demo.composer-transform";
const permissions = ["composer.transform"];
const draft = { id: "rewrite", text: "  private draft\n" };

function fixture(t, source, services = {}) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "transform-runtime-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id: pluginId, name: pluginId, version: "1.0.0", main: "main.cjs", permissions,
    contributes: { composerTransforms: [{ id: draft.id, title: "Rewrite" }] },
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
    return { pluginId, runtimeId: runtime.getLoaded(pluginId).runtimeId, ...draft };
  }
  return { runtime, load };
}

test("transform-only plugin receives exactly the selected draft and optional model key", async t => {
  const { runtime, load } = fixture(t, `
    exports.onComposerTransform = async (...args) => {
      const access = await pi.session.getActive().then(() => 'unexpected', e => e.code);
      return JSON.stringify({ args, access });
    };
  `);
  const request = await load();
  for (const extra of [{}, { modelKey: "provider/model" }]) {
    const answer = await runtime.runComposerTransform({
      ...request, ...extra, sessionId: "private", projectPath: "private", attachments: ["private"], invocationId: "other",
    });
    assert.deepEqual(JSON.parse(answer), { args: [{ ...draft, ...extra }], access: "PERMISSION_DENIED" });
  }
});

test("only a ready, current, granted runtime may run a declared transform", async t => {
  let duringLoad;
  const denied = { code: "PERMISSION_DENIED" };
  const { runtime, load } = fixture(t, `
    exports.onLoad = () => pi.ui.showToast('loading');
    exports.onComposerTransform = input => input.text;
  `, { showToast() {
    duringLoad = assert.rejects(runtime.runComposerTransform({
      pluginId, runtimeId: runtime.getLoaded(pluginId).runtimeId, ...draft,
    }), denied);
  } });
  const first = await load();
  await duringLoad;
  await assert.rejects(runtime.runComposerTransform({ ...first, id: "unknown" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(runtime.runComposerTransform({ ...first, runtimeId: undefined }), denied);
  const next = await load();
  await duringLoad;
  await assert.rejects(runtime.runComposerTransform(first), denied);
  assert.equal(await runtime.runComposerTransform(next), draft.text);
  const revoked = await load([]);
  await duringLoad;
  await assert.rejects(runtime.runComposerTransform(revoked), denied);
});

test("input and output enforce nonblank text and 100000 UTF-16 units without trimming", async t => {
  const { runtime, load } = fixture(t, `
    exports.onComposerTransform = ({ text }) => {
      if (text === 'blank') return ' \\n';
      if (text === 'large') return 'x'.repeat(100001);
      if (text === 'object') return { text: 'not a string' };
      return text;
    };
  `);
  const request = await load();
  const limit = "\u{1f642}".repeat(50_000);
  assert.equal(await runtime.runComposerTransform({ ...request, text: limit }), limit);
  for (const text of ["", " \n", null, {}, limit + "x"]) {
    await assert.rejects(runtime.runComposerTransform({ ...request, text }), { code: "INVALID_ARGUMENT" });
  }
  for (const modelKey of [{}, " ", "x".repeat(513)]) {
    await assert.rejects(runtime.runComposerTransform({ ...request, modelKey }), { code: "INVALID_ARGUMENT" });
  }
  for (const text of ["blank", "large", "object"]) {
    await assert.rejects(runtime.runComposerTransform({ ...request, text }), { code: "PLUGIN_INVALID_RESULT" });
  }
});

test("a missing or throwing hook never falls back to a panel or echoes private errors", async t => {
  for (const source of [
    `exports.onPanelInvoke = () => 'panel';`,
    `exports.onComposerTransform = async ({ text }) => { throw Object.assign(new Error(text), { code: text }); };`,
  ]) {
    const audit = [];
    const { runtime, load } = fixture(t, source, { audit: entry => audit.push(entry) });
    await assert.rejects(runtime.runComposerTransform(await load()), {
      code: "PLUGIN_CALL_FAILED", message: "Composer transform failed",
    });
    assert.doesNotMatch(JSON.stringify(audit), /private draft/);
  }
});

test("a grant revoked while the child works discards its answer", async t => {
  const { runtime, load } = fixture(t, `
    exports.onComposerTransform = async ({ text }) => { await pi.ui.showToast('started'); return text; };
  `, { showToast: () => runtime.getLoaded(pluginId).permissions.clear() });
  await assert.rejects(runtime.runComposerTransform(await load()), { code: "PERMISSION_DENIED" });
});

test("abort, timeout and unload revoke only the active call and block concurrent dispatch", { timeout: 15000 }, async t => {
  let started;
  const { runtime, load } = fixture(t, `
    exports.onComposerTransform = ({ text }) => {
      if (text === 'retry') return text;
      void pi.ui.showToast('started');
      return new Promise(() => {});
    };
  `, { showToast: () => started() });
  const request = await load();
  async function begin(code, signal, input = request) {
    const ready = new Promise(resolve => { started = resolve; });
    const done = assert.rejects(runtime.runComposerTransform(input, signal), { code, message: "Composer transform failed" });
    await ready;
    return { done };
  }
  const controller = new AbortController();
  const cancelled = await begin("ABORTED", controller.signal);
  await assert.rejects(runtime.runComposerTransform(request), { code: "CONFLICT" });
  controller.abort(new Error("private reason"));
  await cancelled.done;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const timeout = await begin("TIMEOUT");
    t.mock.timers.tick(30_000);
    await timeout.done;
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(await runtime.runComposerTransform({ ...request, text: "retry" }), "retry");
  // A plugin that never settles a cancelled promise must not accumulate unlimited work.
  for (let retry = 0; retry < 2; retry++) {
    const abort = new AbortController();
    const retrying = await begin("ABORTED", abort.signal);
    abort.abort();
    await retrying.done;
  }
  await assert.rejects(runtime.runComposerTransform({ ...request, text: "retry" }), { code: "CONFLICT" });
  const fresh = await load();
  const pending = await begin("PLUGIN_UNLOADED", undefined, fresh);
  await runtime.unload(pluginId);
  await pending.done;
});
