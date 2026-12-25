import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), "pi-composer-suggestion-data-"));
process.env.ASTERDESK_DATA_DIR = dataDir;
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const {
  PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
} = await import("@asterdesk/plugin-sdk");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writePlugin({ id, permissions = [], main }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-composer-suggestion-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, id, name: id, version: "0.0.1", main: "main.js", permissions }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

function makeRuntime(t, services = {}) {
  const audits = [];
  const toasts = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getLocale: () => "en",
    showToast: (message) => toasts.push(message),
    audit: (entry) => audits.push(entry),
    ...services,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return { runtime, audits, toasts };
}

/** Wait for the plugin's own report, which arrives after its `onLoad`. */
async function lastToast(toasts, expected) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (toasts.length > 0 && toasts.at(-1).startsWith(expected)) return toasts.at(-1);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no ${expected} toast; got ${JSON.stringify(toasts)}`);
}

test("a suggestion crosses from the plugin process with the text the shell draws", async (t) => {
  const offers = [];
  const { runtime, audits, toasts } = makeRuntime(t, {
    isPluginActiveInProject: () => true,
    suggestComposer: async (offer) => {
      offers.push(offer);
      return { shown: true };
    },
  });
  const dir = writePlugin({
    id: "demo.suggestion",
    permissions: ["composer.suggest"],
    main: `module.exports = {
      onLoad: async () => {
        const result = await pi.composer.suggest({
          sessionId: " session-1 ",
          turnId: "turn-1",
          text: "  Write\\nthe   failing test  ",
          ttlMs: 5000,
        });
        await pi.ui.showToast(JSON.stringify(result));
      },
    };`,
  });

  await runtime.loadFromPath(dir);
  assert.equal(await lastToast(toasts, "{"), '{"shown":true}');
  assert.deepEqual(offers, [
    {
      pluginId: "demo.suggestion",
      sessionId: "session-1",
      turnId: "turn-1",
      text: "Write the failing test",
      ttlMs: 5000,
    },
  ]);
  assert.equal(audits.some((entry) => entry.api === "composer.suggest" && entry.ok), true);
});

test("the host bounds the text and the lifetime instead of refusing them", async (t) => {
  const offers = [];
  const { runtime, toasts } = makeRuntime(t, {
    isPluginActiveInProject: () => true,
    suggestComposer: async (offer) => {
      offers.push(offer);
      return { shown: false, reason: "draft-not-empty" };
    },
  });
  const dir = writePlugin({
    id: "demo.suggestion.bounds",
    permissions: ["composer.suggest"],
    main: `module.exports = {
      onLoad: async () => {
        await pi.composer.suggest({ sessionId: "s", text: "x".repeat(500) });
        await pi.composer.suggest({ sessionId: "s", text: "y", ttlMs: 9_000_000 });
        await pi.ui.showToast(JSON.stringify(await pi.composer.suggest({ sessionId: "s", text: "z" })));
      },
    };`,
  });

  await runtime.loadFromPath(dir);
  assert.equal(await lastToast(toasts, "{"), '{"shown":false,"reason":"draft-not-empty"}');
  assert.equal(offers[0].text.length, PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS);
  assert.equal(offers[1].ttlMs, PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS);
  assert.equal(offers[2].ttlMs, PLUGIN_COMPOSER_SUGGESTION_TTL_MS);
});

test("a suggestion for a session the shell is not showing is a miss, not a throw", async (t) => {
  const { runtime, toasts } = makeRuntime(t, {
    // The plugin is scoped to another project, so this conversation is not its.
    isPluginActiveInProject: () => false,
    suggestComposer: async () => {
      throw new Error("the shell must not be asked");
    },
  });
  const dir = writePlugin({
    id: "demo.suggestion.scope",
    permissions: ["composer.suggest"],
    main: `module.exports = {
      onLoad: async () => {
        const result = await pi.composer.suggest({ sessionId: "session-1", text: "hi" });
        await pi.ui.showToast(JSON.stringify(result));
      },
    };`,
  });

  await runtime.loadFromPath(dir);
  assert.equal(await lastToast(toasts, "{"), '{"shown":false,"reason":"session-not-visible"}');
});

test("without the grant the call fails, and no suggestion is offered", async (t) => {
  const offers = [];
  const { runtime, toasts } = makeRuntime(t, {
    suggestComposer: async (offer) => {
      offers.push(offer);
      return { shown: true };
    },
  });
  const dir = writePlugin({
    id: "demo.suggestion.denied",
    permissions: ["composer.suggest"],
    main: `module.exports = {
      onLoad: async () => {
        try {
          await pi.composer.suggest({ sessionId: "session-1", text: "hi" });
          await pi.ui.showToast("NO_ERROR");
        } catch (error) {
          await pi.ui.showToast("ERR:" + (error && error.code ? error.code : String(error)));
        }
      },
    };`,
  });

  // Granted nothing: the manifest declares the permission, the user did not.
  await runtime.loadFromPath(dir, []);
  assert.equal(await lastToast(toasts, "ERR:"), "ERR:PERMISSION_DENIED");
  assert.deepEqual(offers, []);
});

test("a plugin's own clear reaches the shell, and a malformed call does not", async (t) => {
  const cleared = [];
  const { runtime, toasts } = makeRuntime(t, {
    suggestComposer: async () => ({ shown: true }),
    clearComposerSuggestion: (pluginId, sessionId) => cleared.push([pluginId, sessionId]),
  });
  const dir = writePlugin({
    id: "demo.suggestion.clear",
    permissions: ["composer.suggest"],
    main: `module.exports = {
      onLoad: async () => {
        await pi.composer.clearSuggestion({ sessionId: "session-1" });
        await pi.composer.clearSuggestion();
        try {
          await pi.composer.suggest({ sessionId: "  ", text: "hi" });
          await pi.ui.showToast("NO_ERROR");
        } catch (error) {
          await pi.ui.showToast("ERR:" + (error && error.code ? error.code : String(error)));
        }
      },
    };`,
  });

  await runtime.loadFromPath(dir);
  assert.equal(await lastToast(toasts, "ERR:"), "ERR:INVALID_PARAMS");
  assert.deepEqual(cleared, [
    ["demo.suggestion.clear", "session-1"],
    ["demo.suggestion.clear", undefined],
  ]);
});

const { EventEmitter } = await import("node:events");
const { IPC } = await import("@asterdesk/shared");
const { registerComposerSuggestionIpc } = await import("../electron/main/ipc/composer-suggestion-ipc.ts");
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");
const { createComposerSuggestionRelay } = await import("../electron/main/services/composer-suggestion.ts");
const { ComposerSuggestionBridge } = await import("../src/features/chat/composer/plugins/suggestion-bridge.ts");

const target = { sessionId: "session-1", modelKey: "mock/fast" };
function makeVisible(messages, scope = () => true) {
  const host = { async call(method, input) {
    assert.equal(method, "session.get");
    assert.equal(input.id, target.sessionId);
    const session = { id: input.id, projectPath: "/project" };
    if (!input.summaryOnly) {
      assert.deepEqual(input, { id: target.sessionId, messageLimit: 32, contentLimit: 400 });
      session.messages = await messages();
    }
    return { session };
  } };
  const visible = createVisibleSession(() => host, scope);
  visible.set(target);
  return visible;
}

test("visible reads enforce project, identity, pagination and text limits", async () => {
  let allowed = false;
  let reads = 0;
  const visible = makeVisible(() => {
    reads++;
    return [
      ...Array.from({ length: 7 }, (_, id) => ({ id: String(id), role: "user", content: "question" })),
      { id: "answer", role: "assistant", status: "complete", content: "A".repeat(405), thinking: "private", attachments: [{}] },
      { role: "tool", content: "tool result" },
      { role: "user", sessionMessage: {}, content: "worker message" },
      { role: "assistant", status: "streaming", content: "unfinished" },
    ];
  }, (plugin, path) => allowed && plugin === "p" && path === "/project");
  assert.equal(await visible.getActive("p"), null);
  await assert.rejects(visible.listMessages("p", target), { code: "PERMISSION_DENIED" });
  allowed = true;
  await assert.rejects(visible.listMessages("p", { sessionId: "other" }), { code: "PERMISSION_DENIED" });
  for (const extra of [{ cursor: "old" }, { limit: 7 }, { order: "other" }]) {
    await assert.rejects(visible.listMessages("p", { ...target, ...extra }), { code: "INVALID_PARAMS" });
  }
  assert.equal(reads, 0);
  const { items } = await visible.listMessages("p", target);
  assert.deepEqual(items.map((item) => item.id), ["answer", "6", "5", "4", "3", "2"]);
  assert.equal(items[0].content, "A".repeat(400));
  assert.equal(items[0].contentTruncated, true);
  assert.equal("thinking" in items[0] || "attachments" in items[0], false);
});

test("a pending read cannot survive A to B to A or project revocation", async () => {
  for (const revoke of [true, false]) {
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    let allowed = true;
    const visible = makeVisible(() => { entered.resolve(); return result.promise; }, () => allowed);
    const read = visible.listMessages("p", target);
    await entered.promise;
    if (revoke) allowed = false;
    else {
      visible.set({ sessionId: "other" });
      visible.set(target);
    }
    result.resolve([{ role: "user", content: "old draft" }]);
    await assert.rejects(read, { code: "PERMISSION_DENIED" });
  }
});

test("only the main window owns the visible session and suggestion reply until reload or teardown", async () => {
  const handlers = new Map();
  const sender = new EventEmitter();
  const visible = makeVisible(() => []);
  const sent = [];
  const relay = createComposerSuggestionRelay({ getActiveSession: visible.snapshot, sendToRenderer: (_, event) => sent.push(event) });
  registerComposerSuggestionIpc({
    handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: (event) => { if (event.sender !== sender) throw new Error("denied"); },
  }, visible, relay);
  const report = handlers.get(IPC.invoke.pluginComposerActiveSession);
  const reply = handlers.get(IPC.invoke.pluginComposerSuggestionResult);
  await assert.rejects(report({}, target), /denied/);
  const offer = () => relay.offer({ pluginId: "p", sessionId: target.sessionId, text: "next", ttlMs: 1000 });
  for (const event of ["did-start-loading", "render-process-gone", "destroyed"]) {
    await report({ sender }, target);
    const pending = offer();
    const answer = { requestId: sent.at(-1).requestId, shown: true };
    await assert.rejects(reply({}, answer), /denied/);
    assert.deepEqual(await reply({ sender }, answer), { ok: true });
    assert.deepEqual(await pending, { shown: true });
    const abandoned = offer();
    sender.emit(event);
    assert.equal(visible.snapshot(), null);
    assert.equal((await abandoned).shown, false);
    assert.equal(sender.listenerCount("destroyed"), 0);
  }
});

test("an ungranted background plugin cannot read the active conversation", async (t) => {
  const { runtime, toasts } = makeRuntime(t, { visibleSession: makeVisible(() => []) });
  const dir = writePlugin({
    id: "demo.read.denied", permissions: ["session.read.all"],
    main: `module.exports = { async onLoad() {
      const result = [];
      for (const read of [() => pi.session.getActive(), () => pi.session.listMessages({ sessionId: "session-1" })]) {
        try { await read(); result.push("allowed"); } catch (error) { result.push(error.code); }
      }
      await pi.ui.showToast("reads:" + result.join(","));
    } };`,
  });
  await runtime.loadFromPath(dir, []);
  assert.equal(await lastToast(toasts, "reads:"), "reads:PERMISSION_DENIED,PERMISSION_DENIED");
});

test("a same-ID plugin outside bundled resources cannot request a prediction", async (t) => {
  const { runtime, toasts } = makeRuntime(t, {
    visibleSession: makeVisible(() => []), isPluginActiveInProject: () => true,
    tabPredictionPath: join(desktopRoot, "resources/plugins/pi.tab-prediction"),
    predictNextMessage: async () => assert.fail("untrusted prediction"),
  });
  const dir = writePlugin({
    id: "pi.tab-prediction", permissions: ["session.read.all", "agent.complete", "composer.suggest"],
    main: `module.exports = { async onLoad() {
      try { await pi.composer.predictNextMessage({ sessionId: "session-1", turnId: "one" }); }
      catch (error) { await pi.ui.showToast("prediction:" + error.code); }
    } };`,
  });
  await runtime.loadFromPath(dir);
  assert.equal(await lastToast(toasts, "prediction:"), "prediction:PERMISSION_DENIED");
});

test("bundled prediction: enabled setting to completed turn to real child process to editable draft", { timeout: 10000 }, async (t) => {
  const visible = makeVisible(() => assert.fail("prediction must not read excerpts"));
  const bridge = new ComposerSuggestionBridge();
  let draft = "";
  t.after(bridge.register({
    read: () => ({ sessionId: target.sessionId, text: draft, references: [] }),
    write: (text) => { draft = text; },
  }));
  const shown = Promise.withResolvers();
  const completions = [];
  const cleared = [];
  let inScope = true;
  const relay = createComposerSuggestionRelay({
    getActiveSession: visible.snapshot,
    canRestorePrediction: () => runtime.canRestorePrediction(),
    sendToRenderer: (_, event) => {
      if (event.kind === "clear") return bridge.clear(event);
      const result = bridge.offer(event);
      relay.settle({ requestId: event.requestId, ...result });
      shown.resolve(result);
    },
  });
  const { runtime } = makeRuntime(t, {
    visibleSession: visible,
    tabPredictionPath: join(desktopRoot, "resources/plugins/pi.tab-prediction"),
    predictionTarget: relay.predictionTarget,
    predictNextMessage: async (input) => {
      completions.push(input);
      return { text: "Run tests" };
    },
    isPluginActiveInProject: () => inScope,
    suggestComposer: relay.offer,
    clearComposerSuggestion: (id) => { cleared.push(id); relay.clearSuggestion(id); },
    onPluginUnload: (id, wasLoaded) => { if (wasLoaded) cleared.push(id); },
  });
  const plugin = await runtime.loadFromPath(join(desktopRoot, "resources/plugins/pi.tab-prediction"));
  const sender = new EventEmitter();
  const handlers = new Map();
  registerComposerSuggestionIpc({
    handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: event => assert.equal(event.sender, sender),
  }, visible, relay);
  const restore = () => handlers.get(IPC.invoke.pluginComposerActiveSession)({ sender }, { ...target, restorePrediction: true });
  assert.deepEqual(cleared, [], "initial load is not an explicit unload");
  assert.ok(!(await restore()).restorePrediction, "default off");
  await runtime.setPluginSettings(plugin.id, { sessionPredictionsEnabled: true, predictionPrompt: "Keep it short" });
  inScope = false;
  assert.ok(!(await restore()).restorePrediction, "wrong project");
  inScope = true;
  const pending = restore();
  visible.set(target);
  assert.ok(!(await pending).restorePrediction, "stale authorization");
  assert.equal((await restore()).restorePrediction, true);
  assert.equal(completions.length, 0, "restore does not sample again");
  relay.noteTurnStarted(target.sessionId, "turn-1");
  runtime.broadcastEvent("session:turnEnded", [{ sessionId: target.sessionId, turnId: "turn-1", reason: "completed" }]);
  assert.deepEqual(await shown.promise, { shown: true });
  assert.equal(completions.length, 1);
  assert.deepEqual(completions[0], { sessionId: target.sessionId, turnId: "turn-1", prompt: "Keep it short" });
  assert.equal(draft, "");
  assert.equal(bridge.get()?.expiresAt, null);
  assert.equal(bridge.accept(), true);
  assert.equal(draft, "Run tests");
  assert.equal(bridge.get(), null);
  await runtime.disposeAll();
  assert.deepEqual(cleared, [], "shutdown preserves local predictions");
  assert.ok(!(await restore()).restorePrediction, "unloaded plugin");
  await runtime.loadFromPath(join(desktopRoot, "resources/plugins/pi.tab-prediction"));
  assert.deepEqual(cleared, [], "restart preserves local predictions");
  await runtime.unload(plugin.id);
  assert.deepEqual(cleared, [plugin.id], "manual disable clears local predictions");
});

for (const timing of ["before completion", "during sampling"]) {
  test(`bundled prediction stays with A after switching to B ${timing}`, { timeout: 7000 }, async (t) => {
    const rows = new Map();
    const storage = {
      getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value),
      removeItem: key => rows.delete(key), key: i => [...rows.keys()][i], get length() { return rows.size; },
    };
    const other = { sessionId: "session-2", modelKey: "mock/other" };
    const visible = makeVisible(() => assert.fail("no excerpt"));
    const bridge = new ComposerSuggestionBridge(storage);
    const handle = (item) => ({ modelKey: item.modelKey, read: () => ({ sessionId: item.sessionId, text: "", references: [] }) });
    const leave = bridge.register(handle(target));
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    const relay = createComposerSuggestionRelay({
      getActiveSession: visible.snapshot,
      sendToRenderer: (_, event) => {
        if (event.kind === "clear") return bridge.clear(event);
        const result = bridge.offer(event);
        relay.settle({ requestId: event.requestId, ...result });
        delivered.resolve(result);
      },
    });
    const root = join(desktopRoot, "resources/plugins/pi.tab-prediction");
    const samples = [];
    const { runtime } = makeRuntime(t, {
      visibleSession: visible, tabPredictionPath: root, predictionTarget: relay.predictionTarget,
      isPluginActiveInProject: () => visible.snapshot()?.sessionId === target.sessionId,
      suggestComposer: relay.offer,
      predictNextMessage: async input => { samples.push(input); started.resolve(); return reply.promise; },
    });
    const plugin = await runtime.loadFromPath(root);
    await runtime.setPluginSettings(plugin.id, { sessionPredictionsEnabled: true });
    relay.noteTurnStarted(target.sessionId, "turn-A");
    const finish = () => runtime.broadcastEvent("session:turnEnded", [{ sessionId: target.sessionId, turnId: "turn-A", reason: "completed" }]);
    if (timing === "during sampling") { finish(); await started.promise; }
    leave();
    visible.set(other);
    const exit = bridge.register(handle(other));
    if (timing === "before completion") finish();
    reply.resolve({ text: "Only A" });
    assert.equal((await delivered.promise).shown, false);
    assert.equal(bridge.get(), null);
    assert.equal(rows.size, 1);
    exit();
    visible.set(target);
    const back = new ComposerSuggestionBridge(storage);
    const editor = handle(target);
    back.register(editor);
    assert.equal(back.get(), null);
    assert.equal(await runtime.canRestorePrediction(), true);
    back.restore(editor);
    assert.equal(back.get()?.text, "Only A");
    assert.equal(back.get()?.sessionId, target.sessionId);
    assert.deepEqual(samples.map(x => x.turnId), ["turn-A"]);
  });
}

test("background authorization rechecks the originating project, model and session existence", async () => {
  let inScope = true;
  let session = { id: target.sessionId, providerId: "mock", modelId: "fast", projectPath: "/source" };
  const host = { async call(method, input) {
    assert.equal(method, "session.get");
    assert.deepEqual(input, { id: target.sessionId, summaryOnly: true });
    return { session };
  } };
  const visible = createVisibleSession(() => host, (id, project) =>
    inScope && id === "pi.tab-prediction" && project === "/source");
  visible.set({ sessionId: "other" });
  assert.equal(await visible.allowsPrediction(target), true);
  inScope = false;
  assert.equal(await visible.allowsPrediction(target), false);
  inScope = true;
  session.modelId = "different";
  assert.equal(await visible.allowsPrediction(target), false);
  session = null;
  assert.equal(await visible.allowsPrediction(target), false);
});

async function candidateFixture(t, permissions = ["composer.suggest"]) {
  const state = { session: { sessionId: "s" }, revision: 0, now: Date.now(), allowed: true, draft: "" };
  const bridge = new ComposerSuggestionBridge();
  const release = bridge.register({
    read: () => ({ sessionId: "s", revision: state.revision, text: state.draft, references: [], pasting: false }),
    write: text => { state.draft = text; },
  });
  const frames = [];
  const relay = createComposerSuggestionRelay({
    getActiveSession: () => state.session,
    now: () => state.now,
    canSuggest: async () => state.allowed,
    sendToRenderer(channel, frame) {
      frames.push(frame);
      if (frame.kind === "clear") return bridge.clear(frame);
      const result = frame.kind === "probe" ? bridge.probe(frame) : bridge.offer(frame);
      relay.settle({ requestId: frame.requestId, ...result });
    },
  });
  relay.noteTurnStarted("s", "t");
  const replies = new Map();
  const { runtime } = makeRuntime(t, {
    composerTargets: relay.targets, isPluginActiveInProject: () => true,
    showToast: message => {
      const { seq, result } = JSON.parse(message);
      replies.get(seq)?.(result);
      replies.delete(seq);
    },
  });
  t.after(() => { release(); relay.dispose(); });
  const id = "demo.candidates";
  const dir = writePlugin({ id, permissions, main: `exports.onLoad = () => {
    pi.events.on("session:turnEnded", async ({ seq, op, input }) => {
      let result;
      try {
        result = op === "caps" ? await pi.app.getCapabilities() : { value: await pi.composer[op](input) };
      } catch (error) { result = { code: error.code }; }
      await pi.ui.showToast(JSON.stringify({ seq, result }));
    });
  };` });
  await runtime.loadFromPath(dir);
  let seq = 0;
  const call = (op, input) => new Promise((resolve, reject) => {
    const key = ++seq;
    const timer = setTimeout(() => reject(new Error("Missing plugin reply: " + op)), 5000);
    replies.set(key, value => { clearTimeout(timer); resolve(value); });
    runtime.broadcastEvent("session:turnEnded", [{ seq: key, op, input }]);
  });
  const probe = async (input = { sessionId: "s", turnId: "t" }) => (await call("getSuggestionTarget", input)).value;
  const offer = (target, candidates = [" First  line ", "Second", "Second"]) => call("suggestCandidates", { target, candidates });
  return { id, state, frames, bridge, relay, call, probe, offer };
}

test("process plugin probes an empty editor and offers a single-use normalized group", async t => {
  const f = await candidateFixture(t);
  assert.equal((await f.call("caps")).composerSuggestionCandidates, true);
  const token = await f.probe();
  assert.equal(typeof token, "string");
  assert.equal(f.bridge.get(), null);
  assert.deepEqual(await f.offer(token), { value: { shown: true } });
  assert.deepEqual(f.bridge.get().group.candidates, ["First line", "Second"]);
  assert.equal(f.state.draft, "");
  assert.equal((await f.offer(token)).value.shown, false);
  assert.equal(f.frames.filter(frame => frame.kind === "offer").length, 1);
  assert.equal(f.bridge.cycle(1), true);
  assert.equal(f.bridge.accept(), true);
  assert.equal(f.state.draft, "Second");
  assert.equal(await f.probe(), null);
});

test("candidates reject missing permission, including the probe", async t => {
  const f = await candidateFixture(t, []);
  assert.equal((await f.call("caps")).composerSuggestionCandidates, false);
  assert.equal((await f.call("caps")).composerSessionSuggestions, false);
  assert.equal((await f.call("getSuggestionTarget", { sessionId: "s", turnId: "t" })).code, "PERMISSION_DENIED");
  assert.equal((await f.offer("invented")).code, "PERMISSION_DENIED");
  assert.deepEqual(f.frames.map(frame => frame.kind), ["clear"]);
});

test("groups fail closed on changes, edits back to empty, and unavailable retention service", async t => {
  const f = await candidateFixture(t);
  assert.equal(await f.probe({ sessionId: "s", turnId: "old" }), null);
  assert.equal(await f.probe({ sessionId: "s", turnId: "t", retainForSession: true }), null);
  for (const change of [() => f.state.revision++, () => { f.state.session = { sessionId: "s" }; },
    () => { f.state.now += 60_001; }, () => { f.state.allowed = false; }, () => f.relay.clearPlugin(f.id),
    () => f.relay.noteTurnStarted("s", "next")]) {
    f.state.allowed = true;
    const token = await f.probe();
    assert.equal(typeof token, "string");
    change();
    assert.equal((await f.offer(token)).value.shown, false);
    assert.equal(f.bridge.get(), null);
  }
});

test("a target cannot be taken by another plugin or consumed twice in parallel", async t => {
  const f = await candidateFixture(t);
  const token = await f.probe();
  const owner = { pluginId: "other", current: () => true };
  assert.equal((await f.relay.targets.deliver(owner, token, ["wrong"], 5000)).shown, false);
  for (const invalid of [[], [""], [false], ["a", "b", "c", "d"]]) {
    assert.equal((await f.offer(token, invalid)).code, "INVALID_PARAMS");
  }
  for (const controls of [null, [], { navigate: "yes" }, { regenerate: 1 }]) {
    const result = await f.call("suggestCandidates", { target: token, candidates: ["Valid"], controls });
    assert.equal(result.code, "INVALID_PARAMS");
  }
  const results = await Promise.all([f.offer(token), f.offer(token)]);
  assert.equal(results.filter(r => r.value.shown).length, 1);
});

test("retained candidates cross the process and main-window IPC; only the offering child can regenerate", { timeout: 10000 }, async t => {
  const visible = makeVisible(() => assert.fail("no draft or transcript reads"));
  const sender = new EventEmitter();
  const handlers = new Map();
  const frames = [];
  const offered = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  const bridge = new ComposerSuggestionBridge();
  const editor = {
    sessionId: target.sessionId,
    read: () => ({ sessionId: target.sessionId, draftKey: "private", revision: 3, text: "", references: [] }),
    write: () => assert.fail("regeneration must never write the draft"),
  };
  const leave = bridge.register(editor);
  t.after(() => bridge.dispose());
  const relay = createComposerSuggestionRelay({
    getActiveSession: visible.snapshot,
    bindRetained: visible.bindSuggestion,
    sendToRenderer(_, frame) {
      frames.push(frame);
      if (frame.kind === "clear") return bridge.clear(frame);
      const result = frame.kind === "probe" ? bridge.probe(frame) : bridge.offer(frame);
      void reply({ requestId: frame.requestId, ...result });
    },
  });
  t.after(() => relay.dispose());
  registerComposerSuggestionIpc({
    handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: event => assert.equal(event.sender, sender),
  }, visible, relay);
  const report = input => handlers.get(IPC.invoke.pluginComposerActiveSession)({ sender }, input);
  const reply = input => handlers.get(IPC.invoke.pluginComposerSuggestionResult)({ sender }, input);
  const { runtime } = makeRuntime(t, {
    composerTargets: relay.targets,
    clearComposerSuggestion: relay.clearSuggestion,
    onPluginUnload: id => relay.clearPlugin(id),
    isPluginActiveInProject: () => visible.snapshot()?.sessionId === target.sessionId,
    showToast(message) {
      if (message === "switch") {
        leave();
        void report({ sessionId: "elsewhere" });
      }
      else if (message.startsWith("offered:")) offered.resolve(JSON.parse(message.slice(8)));
      else refreshed.resolve(JSON.parse(message));
    },
  });
  await report(target);
  relay.noteTurnStarted(target.sessionId, "turn");
  const plugin = writePlugin({ id: "demo.retained", permissions: ["composer.suggest"], main: `
    exports.onLoad = async () => {
      const probe = { sessionId: "session-1", turnId: "turn", retainForSession: true };
      pi.events.on("composer:suggestionRegenerate", async event => {
        const target = await pi.composer.getSuggestionTarget({ ...probe, replaceRequestId: event.requestId });
        const result = await pi.composer.suggestCandidates({ target, candidates: ["Refreshed"] });
        await pi.ui.showToast(JSON.stringify({ event, result }));
      });
      const caps = await pi.app.getCapabilities();
      const target = await pi.composer.getSuggestionTarget(probe);
      if (!target) return pi.ui.showToast("offered:null");
      await pi.ui.showToast("switch");
      const controls = { navigate: true, regenerate: true, other: "ignore" };
      const result = await pi.composer.suggestCandidates({ target, candidates: ["First", "Second"], controls });
      await pi.ui.showToast("offered:" + JSON.stringify({ supported: caps.composerSessionSuggestions, result }));
    };` });
  await runtime.loadFromPath(plugin);
  assert.deepEqual(await offered.promise, { supported: true, result: { shown: false, reason: "session-not-visible" } });
  const group = frames.at(-1);
  assert.equal(bridge.get(), null);
  assert.equal(group.retainForSession, true);
  assert.equal(frames.some(frame => "draftKey" in frame || "revision" in frame || "projectPath" in frame), false);
  assert.deepEqual(group.controls, { navigate: true, regenerate: true });
  assert.equal(group.probeId, frames.at(-2).requestId);
  assert.equal(Number.isFinite(group.expiresAt), true);
  const action = { action: "regenerate", requestId: group.requestId, shown: false, sessionId: target.sessionId };
  assert.deepEqual(await reply(action), { ok: false });
  bridge.register(editor);
  await report(target);
  assert.equal(bridge.get()?.text, "First");
  assert.deepEqual(await reply({ ...action, shown: true }), { ok: false });
  assert.deepEqual(await reply({ ...action, sessionId: "elsewhere" }), { ok: false });
  assert.deepEqual(await reply(action), { ok: true });
  assert.deepEqual(await refreshed.promise, {
    event: { sessionId: target.sessionId, turnId: "turn", requestId: group.requestId }, result: { shown: true },
  });
  assert.equal(frames.at(-2).replaceRequestId, group.requestId);
  assert.deepEqual(frames.at(-1).candidates, ["Refreshed"]);
  assert.equal(bridge.get()?.text, "Refreshed");
  assert.deepEqual(await reply(action), { ok: false });
  assert.deepEqual(await reply({ ...action, requestId: frames.at(-1).requestId }), { ok: false });
  await runtime.unload("demo.retained");
  assert.equal(bridge.get(), null);
});

test("retained authorization ties summary-only reads to the original project, session, host and current scope", async () => {
  let session = { id: target.sessionId, projectPath: "/original" };
  let grant = true;
  let host = { async call(method, input) {
    assert.equal(method, "session.get");
    assert.deepEqual(input, { id: target.sessionId, summaryOnly: true });
    return { session };
  } };
  const visible = createVisibleSession(() => host, id => id === "demo" && grant);
  visible.set(target);
  const first = visible.snapshot();
  const recheck = await visible.bindSuggestion("demo", first);
  visible.set({ sessionId: "other" });
  assert.equal(await visible.bindSuggestion("demo", first), null);
  assert.equal(await recheck(), true);
  grant = false;
  assert.equal(await recheck(), false);
  grant = true;
  session.projectPath = "/moved";
  assert.equal(await recheck(), false);
  session = { id: "wrong", projectPath: "/original" };
  assert.equal(await recheck(), false);
  session = null;
  assert.equal(await recheck(), false);
  session = { id: target.sessionId, projectPath: "/original" };
  host = { ...host };
  assert.equal(await recheck(), false);
});
