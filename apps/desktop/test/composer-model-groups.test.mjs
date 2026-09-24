import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as models from "../src/lib/composer-models.ts";
import * as shared from "@asterdesk/shared";

const require = createRequire(import.meta.url);
const hookSource = readFileSync(new URL("../src/features/chat/composer/hooks/useComposerModelMenu.ts", import.meta.url), "utf8");
const code = ts.transpileModule(hookSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const provider = (id) => ({ id, name: "Same account name", enabled: true, authKind: "none", models: ["one", "two"].map((id) => ({ id, contextWindow: 128000, maxTokens: 8192, thinkingLevels: [], defaultThinkingLevel: null })) });
function fixture() {
  const slots = []; let cursor = 0;
  const calls = [];
  const state = { providers: [provider("a"), provider("b")], providerModels: {}, loadProviderModels: () => {}, configureActiveSession: async (config) => calls.push(config), showToast: () => {} };
  const react = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useMemo: (fn) => fn(), useEffect: () => {},
  };
  const exports = {};
  new Function("require", "exports", code)((id) => {
    if (id === "react") return react;
    if (id === "@asterdesk/shared") return shared;
    if (id.endsWith("/app-store")) return { useAppStore: (selector) => selector(state) };
    if (id.endsWith("/composer-models")) return models;
    if (id.endsWith("/session-thinking")) return { providerThinkingLevels: () => ["off", "high"] };
    if (id === "../model") return { sessionThinkingMenuLevels: (levels) => levels, thinkingProviderForModel: (provider) => provider, thinkingLevelForProvider: () => "high" };
    if (id.endsWith("/thinking-commit-queue")) return { createLatestCommitQueue: () => ({ invalidate() {}, idle: async () => {}, commit: async () => true }) };
    return require(id);
  }, exports);
  const render = () => { cursor = 0; return exports.useComposerModelMenu({ mode: "agent", activeSessionId: "s1", provider: state.providers[0], modelId: "one", thinkingLevel: "high", controlsBlocked: false }); };
  return { render, state, calls };
}

test("accounts default collapsed and expand independently by ID without changing model configuration", () => {
  const f = fixture();
  assert.equal(f.render().modelGroups.length, 2);
  assert.ok(f.render().modelGroups.every((group) => !group.expanded));
  assert.equal(f.render().flatModels.length, 0);
  f.render().toggleModelGroup("a");
  assert.deepEqual(f.render().modelGroups.map((group) => group.expanded), [true, false]);
  assert.deepEqual(f.render().flatModels.map((entry) => entry.provider.id), ["a", "a"]);
  f.render().toggleModelGroup("b");
  assert.equal(f.render().flatModels.length, 4);
  f.render().setModelHighlight(3);
  f.render().toggleModelGroup("a");
  assert.equal(f.render().modelHighlight, -1);
  assert.deepEqual(f.render().flatModels.map((entry) => entry.provider.id), ["b", "b"]);
  assert.deepEqual(f.calls, []);
});

test("search reveals matches temporarily, clearing search restores account choices", () => {
  const f = fixture();
  f.render().toggleModelGroup("a");
  f.render().setQuery("two");
  assert.ok(f.render().modelGroups.every((group) => group.expanded));
  assert.deepEqual(f.render().flatModels.map((entry) => entry.model.modelId), ["two", "two"]);
  f.render().toggleModelGroup("b", false);
  assert.ok(f.render().modelGroups.every((group) => group.expanded));
  f.render().setQuery("");
  assert.deepEqual(f.render().modelGroups.map((group) => group.expanded), [true, false]);
  f.render().setQuery("does-not-exist");
  assert.equal(f.render().modelGroups.length, 0);
});

test("choosing a visible model keeps the existing provider/model commit contract", async () => {
  const f = fixture();
  f.render().toggleModelGroup("b");
  const entry = f.render().flatModels[1];
  await f.render().selectModel(entry.provider, entry.model.modelId);
  assert.deepEqual(f.calls, [{ mode: "agent", providerId: "b", modelId: "two", thinkingLevel: "high" }]);
  assert.equal(f.render().view, "root");
});

test("keyboard visits group headings and visible models, left/right on headings controls disclosure", () => {
  const previousElement = globalThis.HTMLElement;
  const previousInput = globalThis.HTMLInputElement;
  class Element { constructor(dataset = {}) { this.dataset = dataset; } closest() { return this.dataset.modelGroupToggle ? this : null; } focus() { focused = this; } }
  class Input extends Element {}
  let focused;
  globalThis.HTMLElement = Element; globalThis.HTMLInputElement = Input;
  try {
    const f = fixture(); f.render().showView("model");
    const a = new Element({ modelGroupToggle: "a" }), b = new Element({ modelGroupToggle: "b" });
    const one = new Element({ modelIndex: "0" });
    f.render().modelListRef.current = { querySelectorAll: () => f.render().modelGroups[0].expanded ? [a, one, b] : [a, b] };
    const key = (target, key) => f.render().onMenuKeyDown({ key, target, nativeEvent: {}, preventDefault() {} });
    key(new Input(), "ArrowDown"); assert.equal(focused, a);
    key(a, "ArrowDown"); assert.equal(focused, b);
    key(a, "ArrowRight"); assert.equal(f.render().modelGroups[0].expanded, true);
    key(a, "ArrowDown"); assert.equal(focused, one); assert.equal(f.render().modelHighlight, 0);
    key(a, "ArrowLeft"); assert.equal(f.render().modelGroups[0].expanded, false); assert.equal(f.render().view, "model");
    assert.equal(f.render().flatModels.length, 0);
    assert.deepEqual(f.calls, []);
  } finally { globalThis.HTMLElement = previousElement; globalThis.HTMLInputElement = previousInput; }
});

test("collapsed accounts are not confused with no results and preserve model metadata", () => {
  const source = readFileSync(new URL("../src/features/chat/composer/ComposerModelPicker.tsx", import.meta.url), "utf8");
  assert.match(source, /aria-expanded=\{group.expanded\}/);
  assert.match(source, /data-model-group-toggle=\{group.provider.id\}/);
  assert.match(source, /group.expanded \? group.models.map/);
  assert.match(source, /modelGroups.length === 0/);
  assert.match(source, /composerModelBadges\(model, group.provider\)/);
  assert.match(source, /formatTokenCount\(model.contextWindow\)/);
});
