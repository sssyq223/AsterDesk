import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../resources/plugins/pi.tab-prediction/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
const entry = await import(new URL(manifest.main, root));
const defaults = Object.fromEntries(manifest.contributes.settings.map(({ key, default: value }) => [key, value]));

async function load(t, initial = { predictionsEnabled: true }) {
  const listeners = new Map();
  let settings = { ...defaults, ...initial };
  const state = {
    active: { sessionId: "s", modelKey: "p/session" },
    items: [{ role: "assistant", content: "The change is ready." }],
    models: [{ key: "p/fast", thinkingLevels: ["off", "high"] }, { key: "p/default", isDefault: true }, { key: "p/session" }],
    answer: { text: "Next message: “Run\n the tests”" },
    reads: [], completions: [], effects: [],
    turn: (turnId, reason = "completed") => listeners.get("session:turnEnded")({ sessionId: "s", turnId, reason }),
    change(partial) {
      settings = { ...settings, ...partial };
      return listeners.get("plugin:settingsChanged")(settings);
    },
    listeners,
  };
  globalThis.pi = {
    plugin: { getSettings: async () => settings },
    events: {
      on: (name, listener) => listeners.set(name, listener),
      off(name, listener) {
        assert.equal(listeners.get(name), listener);
        listeners.delete(name);
      },
    },
    session: {
      getActive: async () => state.active,
      async listMessages(input) {
        state.reads.push(input);
        return { items: state.items };
      },
    },
    models: { list: async () => state.models },
    agent: {
      async complete(input) {
        state.completions.push(input);
        return state.answer;
      },
    },
    composer: {
      async suggest(input) {
        state.effects.push(input);
        return { shown: true };
      },
      async clearSuggestion() { state.effects.push("clear"); },
    },
  };
  t.after(async () => {
    if (listeners.size) await entry.onUnload();
    delete globalThis.pi;
  });
  await entry.onLoad();
  return state;
}

test("the bundled plugin declares only generated settings and the four prediction permissions", () => {
  assert.equal(manifest.id, "pi.tab-prediction");
  assert.equal(manifest.enabledByDefault, false);
  assert.equal(defaults.predictionsEnabled, false);
  assert.deepEqual(Object.keys(manifest.contributes), ["settings"]);
  assert.equal(manifest.ui, undefined);
  assert.deepEqual([...manifest.permissions].sort(), ["agent.complete", "composer.suggest", "models.list", "session.read.all"]);
  for (const locale of ["en", "zh-CN"]) {
    const { name, description, safetyNotes } = manifest.i18n[locale];
    assert.ok(name && description && safetyNotes);
  }
});

test("only explicit opt-in reads the visible tail, suggests a draft, and clears on opt-out", async (t) => {
  const h = await load(t, {});
  await h.turn("off");
  await h.change({ predictionsEnabled: "true" });
  await h.turn("invalid");
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.completions, []);
  await h.change({ predictionsEnabled: true });
  h.items = [
    { role: "assistant", content: "Fixed\n  it." },
    { role: "tool", content: "tool data" },
    { role: "user", content: "Check \uFFFCthis" },
    { role: "system", content: "private instructions" },
    { role: "assistant", content: "x".repeat(401) },
    { role: "user", content: "Start" },
    { role: "user", content: "outside tail" },
  ];
  await h.turn("one");
  assert.deepEqual(h.reads, [{ sessionId: "s", limit: 6 }]);
  const [request] = h.completions;
  assert.equal(request.modelKey, "p/session");
  assert.match(request.system, /single line/);
  assert.equal(request.thinkingLevel, undefined);
  assert.ok(!request.includeSessionContext);
  assert.deepEqual(request.messages, [{
    role: "user", content: `User: Start\nAssistant: ${"x".repeat(400)}\nUser: Check this\nAssistant: Fixed it.`,
  }]);
  assert.deepEqual(h.effects, [{ sessionId: "s", turnId: "one", text: "Run the tests", ttlMs: 120_000 }]);
  await h.change({ predictionsEnabled: false });
  await h.turn("two");
  assert.equal(h.effects.at(-1), "clear");
  assert.equal(h.reads.length, 1);
});

test("pinned model, supported thinking level, bounded custom prompt and Unicode output", async (t) => {
  const h = await load(t, {
    predictionsEnabled: true, predictionModelKey: " p/fast ", predictionThinkingLevel: "xhigh",
    predictionPrompt: "a".repeat(8001),
  });
  h.answer = { text: `建议：「${"𠮷".repeat(121)}」` };
  await h.turn("one");
  assert.equal(h.completions[0].modelKey, "p/fast");
  assert.equal(h.completions[0].thinkingLevel, "high");
  assert.equal(h.completions[0].system, "a".repeat(8000));
  assert.equal(h.effects[0].text, "𠮷".repeat(120));
  h.answer = { text: "  \n" };
  await h.turn("empty");
  assert.equal(h.effects.length, 1);
});

test("an unavailable pin falls back through the session, host default, and first ready model", async (t) => {
  const h = await load(t, { predictionsEnabled: true, predictionModelKey: "gone/model" });
  await h.turn("one");
  h.active = { sessionId: "s" };
  await h.turn("two");
  h.models = [{ key: "invalid" }, { key: "p/fast" }];
  await h.turn("three");
  assert.deepEqual(h.completions.map((input) => input.modelKey), ["p/session", "p/default", "p/fast"]);
});

test("invalid, aborted, failed, background, and hidden turns never read the transcript", async (t) => {
  const h = await load(t);
  await h.turn(" ");
  await h.turn("one", "aborted");
  await h.turn("two", "error");
  h.active = { sessionId: "elsewhere" };
  await h.turn("three");
  h.active = null;
  await h.turn("four");
  assert.deepEqual(h.reads, []);
  h.active = { sessionId: "s" };
  h.items = [{ role: "tool", content: "tool data" }];
  await h.turn("five");
  h.items = [{ role: "user", content: "Hello" }];
  h.models = [];
  await h.turn("six");
  assert.deepEqual(h.completions, []);
});

test("duplicate events share one claim; at most three completions in a rolling minute", async (t) => {
  const now = t.mock.method(Date, "now", () => 1_000);
  const h = await load(t);
  await Promise.all([h.turn("one"), h.turn("one")]);
  await h.turn("two");
  await h.turn("three");
  now.mock.mockImplementation(() => 60_999);
  await h.turn("four");
  assert.deepEqual(h.effects.map((item) => item.turnId), ["one", "two", "three"]);
  assert.equal(h.completions.length, 3);
  now.mock.mockImplementation(() => 61_000);
  await h.turn("one");
  await h.turn("five");
  assert.equal(h.completions.length, 4);
  assert.equal(h.effects.at(-1).turnId, "five");
});

test("a session change during model lookup prevents sending any excerpt", async (t) => {
  const h = await load(t);
  pi.models.list = async () => {
    h.active = null;
    return h.models;
  };
  await h.turn("one");
  assert.deepEqual(h.completions, []);
});

for (const change of ["switch", "newer turn", "opt out and back in", "unload"]) {
  test(`a late completion after ${change} cannot publish a stale suggestion`, async (t) => {
    const h = await load(t);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    pi.agent.complete = () => {
      started.resolve();
      return response.promise;
    };
    const first = h.turn("one");
    await started.promise;
    if (change === "switch") h.active = { sessionId: "other" };
    if (change === "newer turn") {
      pi.agent.complete = async () => ({ text: "New" });
      await h.turn("two");
    }
    if (change === "opt out and back in") {
      await h.change({ predictionsEnabled: false });
      await h.change({ predictionsEnabled: true });
    }
    if (change === "unload") await entry.onUnload();
    response.resolve({ text: "Stale" });
    await first;
    const shown = h.effects.filter((item) => item !== "clear");
    assert.deepEqual(shown.map((item) => item.text), change === "newer turn" ? ["New"] : []);
  });
}

test("unload removes listeners and clears after an already dispatched suggestion", async (t) => {
  const h = await load(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  pi.composer.suggest = async () => {
    started.resolve();
    await finish.promise;
    h.effects.push("shown");
  };
  const turn = h.turn("one");
  await started.promise;
  const unloading = entry.onUnload();
  assert.equal(h.listeners.size, 0);
  finish.resolve();
  await Promise.all([turn, unloading]);
  assert.deepEqual(h.effects, ["shown", "clear"]);
});

test("a provider error stays private and does not block a later turn", async (t) => {
  const h = await load(t);
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(pi.agent, "complete", async () => { throw new Error("private input"); }, { times: 1 });
  await h.turn("one");
  await h.turn("two");
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /private input/);
  assert.deepEqual(h.effects.map((item) => item.turnId), ["two"]);
});
