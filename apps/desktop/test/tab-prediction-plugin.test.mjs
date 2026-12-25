import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../resources/plugins/pi.tab-prediction/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
const entry = await import(new URL(manifest.main, root));
const defaults = Object.fromEntries(manifest.contributes.settings.map(({ key, default: value }) => [key, value]));

async function load(t, initial = { sessionPredictionsEnabled: true }) {
  const listeners = new Map();
  let settings = { ...defaults, ...initial };
  const state = {
    active: { sessionId: "s", modelKey: "p/session" },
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
      async listMessages(input) { state.reads.push(input); throw new Error("unexpected excerpt"); },
    },
    composer: {
      async predictNextMessage(input) {
        state.completions.push(input);
        return state.answer;
      },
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

test("the bundled plugin declares only generated settings and the required prediction permissions", () => {
  assert.equal(manifest.id, "pi.tab-prediction");
  assert.equal(manifest.enabledByDefault, false);
  assert.equal(defaults.sessionPredictionsEnabled, false);
  assert.deepEqual(Object.keys(manifest.contributes), ["settings"]);
  assert.equal(manifest.ui, undefined);
  assert.deepEqual([...manifest.permissions].sort(), ["agent.complete", "composer.suggest", "session.read.all"]);
  for (const locale of ["en", "zh-CN"]) {
    const { name, description, safetyNotes } = manifest.i18n[locale];
    assert.ok(name && description && safetyNotes);
  }
});

test("only explicit opt-in samples a visible turn, suggests a draft, and clears on opt-out", async (t) => {
  const h = await load(t, { predictionsEnabled: true });
  await h.turn("off");
  await h.change({ sessionPredictionsEnabled: "true" });
  await h.turn("invalid");
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.completions, []);
  await h.change({ sessionPredictionsEnabled: true });
  await h.turn("one");
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.completions, [{ sessionId: "s", turnId: "one" }]);
  assert.deepEqual(h.effects, [{ sessionId: "s", turnId: "one", text: "Run the tests" }]);
  await h.change({ sessionPredictionsEnabled: false });
  await h.turn("two");
  assert.equal(h.effects.at(-1), "clear");
  assert.equal(h.completions.length, 1);
});

test("legacy overrides cannot send effective history to a different model; abstention stays empty", async (t) => {
  const h = await load(t, {
    sessionPredictionsEnabled: true, predictionModelKey: "other/provider", predictionThinkingLevel: "xhigh",
    predictionPrompt: "ignored by the child",
  });
  h.answer = { text: `建议：「${"𠮷".repeat(121)}」` };
  await h.turn("one");
  assert.deepEqual(h.completions, [{ sessionId: "s", turnId: "one" }]);
  assert.equal(h.effects[0].text, "𠮷".repeat(120));
  h.answer = { text: " " };
  await h.turn("empty");
  assert.equal(h.effects.length, 1);
});

test("invalid and failed turns skip sampling; a switched composer never redirects a prediction", async (t) => {
  const h = await load(t);
  await h.turn(" ");
  await h.turn("one", "aborted");
  await h.turn("two", "error");
  assert.deepEqual(h.completions, []);
  h.active = { sessionId: "elsewhere" };
  await h.turn("three");
  h.active = null;
  await h.turn("four");
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.effects.map(x => [x.sessionId, x.turnId]), [["s", "three"], ["s", "four"]]);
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

test("an older host never falls back to a transcript completion", async (t) => {
  const h = await load(t);
  delete pi.composer.predictNextMessage;
  await h.turn("one");
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.effects, []);
});

for (const change of ["newer turn", "opt out and back in", "unload"]) {
  test(`a late completion after ${change} cannot publish a stale suggestion`, async (t) => {
    const h = await load(t);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    pi.composer.predictNextMessage = () => {
      started.resolve();
      return response.promise;
    };
    const first = h.turn("one");
    await started.promise;
    if (change === "newer turn") {
      pi.composer.predictNextMessage = async () => ({ text: "New" });
      await h.turn("two");
    }
    if (change === "opt out and back in") {
      await h.change({ sessionPredictionsEnabled: false });
      await h.change({ sessionPredictionsEnabled: true });
    }
    if (change === "unload") await entry.onUnload();
    response.resolve({ text: "Stale" });
    await first;
    const shown = h.effects.filter((item) => item !== "clear");
    assert.deepEqual(shown.map((item) => item.text), change === "newer turn" ? ["New"] : []);
  });
}

test("unload drains a dispatched suggestion without erasing it on app shutdown", async (t) => {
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
  assert.deepEqual(h.effects, ["shown"]);
});

test("a provider error stays private and does not block a later turn", async (t) => {
  const h = await load(t);
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(pi.composer, "predictNextMessage", async () => { throw new Error("private input"); }, { times: 1 });
  await h.turn("one");
  await h.turn("two");
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /private input/);
  assert.deepEqual(h.effects.map((item) => item.turnId), ["two"]);
});
