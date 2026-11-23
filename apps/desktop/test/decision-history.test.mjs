import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import test from "node:test";
import ts from "typescript";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const nativeRequire = createRequire(import.meta.url);
const parser = await import("../src/lib/decision-record.ts");
const questions = [{ question: "Original question", options: ["A", "B"], multiSelect: true }];
const full = { id: "choice", role: "tool", toolName: "asktool", toolCallId: "call", toolStatus: "success", content: "", toolResult: { details: { questions, answers: [["B", "Original custom answer"]] } } };
const preview = { ...full, displayTruncated: true };
const Receipt = "DecisionReceipt";

// Execute the real component and exact-message hook with isolated React state/API.
function harness(initial = { sessionId: "s", source: preview }) {
  let slots = [], effects = [], cursor = 0, props = initial, key;
  const calls = [];
  const same = (a, b) => a && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) { const i = cursor++; slots[i] ??= { value: initial }; const slot = slots[i]; return [slot.value, v => { slot.value = typeof v === "function" ? v(slot.value) : v; }]; },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useEffect(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  function load(path, imports) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const exports = {};
    new Function("require", "exports", js)(name => {
      if (name === "react") return react;
      if (name in imports) return imports[name];
      if (name.startsWith("node:")) return nativeRequire(name);
      throw Error(`Unexpected dependency: ${name}`);
    }, exports);
    return exports;
  }
  const hook = load("../src/hooks/use-tool-message-detail.ts", {
    "../lib/api": { api: { getSessionMessage: (sessionId, messageId) => new Promise((resolve, reject) => calls.push({ sessionId, messageId, resolve, reject })) } },
    "../stores/app-store": { useAppStore: selector => selector({ activeSessionId: props.sessionId, selectingSessionId: null }) },
  });
  const component = load("../src/components/DecisionHistory.tsx", {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-i18next": { useTranslation: () => ({ t: (_key, options) => options?.defaultValue ?? _key }) },
    "@asterdesk/chat-ui/transcript": { DecisionReceipt: Receipt },
    "../hooks/use-tool-message-detail": hook,
    "../lib/decision-record": parser,
  });
  const dispose = () => slots.forEach(slot => slot?.cleanup?.());
  const render = (next = props) => {
    props = next;
    const child = component.DecisionHistory(props);
    if (child.key !== key) { dispose(); slots = []; effects = []; key = child.key; }
    cursor = 0;
    const tree = child.type(child.props);
    effects.splice(0).forEach(fn => fn());
    return tree;
  };
  return { calls, render, dispose, async flush() { for (let i = 0; i < 4; i++) await Promise.resolve(); return render(); } };
}
function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}
const receipt = tree => nodes(tree).find(node => node.type === Receipt);
const button = (tree, label) => nodes(tree).find(node => node.type === "button" && (label === "View decision history" ? node.props.className === "asktool-decision-trigger" : node.props.children === label));
const text = tree => JSON.stringify(tree);

test("preview stays generic; only click fetches exact original questions and answers", async () => {
  const h = harness();
  let tree = h.render();
  assert.equal(h.calls.length, 0); assert.equal(receipt(tree), undefined);
  assert.doesNotMatch(text(tree), /Original question|Original custom answer|answered/);
  button(tree, "View decision history").props.onClick(); tree = h.render();
  assert.match(text(tree), /Loading original decision/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].sessionId, "s"); assert.equal(h.calls[0].messageId, "choice");
  h.calls[0].resolve({ message: full }); tree = await h.flush();
  assert.deepEqual(receipt(tree).props.request.questions, questions);
  assert.deepEqual(receipt(tree).props.answers, [["B", "Original custom answer"]]);
  assert.equal(receipt(tree).props.status, "answered");
  assert.equal(preview.displayTruncated, true);
  assert.equal(receipt(tree).props.initiallyOpen, true, "the original click opens the hydrated viewer");
  h.dispose();
});
test("complete rows use shared read-only receipt without fetching; interrupted rows claim no answer", () => {
  for (const source of [full, { ...full, toolStatus: "error" }]) {
    const h = harness({ sessionId: "s", source }); const tree = h.render();
    assert.equal(h.calls.length, 0);
    assert.equal(receipt(tree).props.status, source.toolStatus === "error" ? "interrupted" : "answered");
    assert.equal(receipt(tree).props.onSubmit, undefined);
    h.dispose();
  }
});
test("error, missing, mismatched, truncated and invalid originals remain generic and retryable", async () => {
  for (const result of [Error("offline private detail"), null, { ...full, id: "wrong" }, preview,
    { ...full, toolResult: {} }, { ...full, toolName: "Bash" }]) {
    const h = harness(); button(h.render(), "View decision history").props.onClick(); h.render();
    if (result instanceof Error) h.calls[0].reject(result); else h.calls[0].resolve({ message: result });
    let tree = await h.flush();
    assert.equal(receipt(tree), undefined);
    assert.match(text(tree), /No answer can be confirmed/);
    assert.doesNotMatch(text(tree), /Original custom answer|offline private detail/);
    assert.ok(button(tree, "Close"));
    button(tree, "Retry").props.onClick(); h.render(); tree = h.render();
    assert.equal(h.calls.length, 2); assert.match(text(tree), /Loading original decision/);
    h.calls[1].resolve({ message: full }); tree = await h.flush(); assert.ok(receipt(tree));
    h.dispose();
  }
});
test("close, session switch, hidden pane and source replacement fence stale answers and reset open intent", async () => {
  for (const next of [null, { sessionId: "other", source: preview }, { sessionId: undefined, source: preview },
    { sessionId: "s", source: { ...preview, id: "other" } }, { sessionId: "s", source: { ...preview, content: "new revision" } }]) {
    const h = harness(); button(h.render(), "View decision history").props.onClick(); let tree = h.render();
    if (next) tree = h.render(next); else { button(tree, "Close").props.onClick(); tree = h.render(); }
    h.calls[0].resolve({ message: full }); tree = await h.flush();
    assert.equal(receipt(tree), undefined); assert.doesNotMatch(text(tree), /Original custom answer/);
    assert.equal(h.calls.length, 1, "replacement never automatically reads a different source");
    assert.equal(button(tree, "View decision history").props["aria-expanded"], false);
    h.dispose();
  }
});
test("invalid complete records and absent session make no success claim or background read", () => {
  for (const props of [{ sessionId: "s", source: { ...full, toolResult: {} } }, { sessionId: undefined, source: preview }]) {
    const h = harness(props); const tree = h.render();
    assert.equal(receipt(tree), undefined); assert.equal(h.calls.length, 0);
    assert.doesNotMatch(text(tree), /answered|Original custom answer/);
    h.dispose();
  }
});
