import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import test from "node:test";
import ts from "typescript";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const nativeRequire = createRequire(import.meta.url);

const questions = [
  { question: "提醒发到哪里比较合适？", options: ["桌面通知", "邮件"], multiSelect: false },
  { question: "周五复盘用哪种方式记录？", options: ["飞书文档", "本地笔记"], multiSelect: false },
];

// Execute the real component (including the dialog it opens) with an isolated
// React hook store keyed per component, so click → dialog is exercised end to end.
function harness() {
  const store = new Map();
  let owner = null;
  let cursor = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) {
      const i = cursor++;
      owner.slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      const slot = owner.slots[i];
      return [slot.value, value => { slot.value = typeof value === "function" ? value(slot.value) : value; }];
    },
    useRef(initial) { const i = cursor++; owner.slots[i] ??= { current: initial }; return owner.slots[i]; },
    useId: () => `id-${owner.slots.length}`,
    useLayoutEffect(fn, deps) {
      const i = cursor++;
      if (!same(owner.slots[i]?.deps, deps)) {
        owner.slots[i]?.cleanup?.();
        owner.slots[i] = { deps, cleanup: fn() };
      }
    },
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  };
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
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
  const t = (key, options) => options?.defaultValue ?? key;
  const component = load("../../../packages/chat-ui/src/decision-quote.tsx", {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "@asterdesk/shared": {
      normalizeChoiceDetails: details => (Array.isArray(details) ? details : null),
    },
    "./question-card.js": { decisionLabel: status => ({ answered: "Answered", unanswered: "No selection", interrupted: "Interrupted" })[status] },
  });
  const expand = node => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") {
      let entry = store.get(node.type);
      if (!entry) store.set(node.type, entry = { slots: [] });
      const previous = owner;
      const previousCursor = cursor;
      owner = entry;
      cursor = 0;
      const out = node.type(node.props);
      owner = previous;
      cursor = previousCursor;
      return expand(out);
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
  };
  const render = props => expand({ type: component.DecisionQuote, props: { t, ...props } });
  return { render };
}

const nodes = (tree, out = []) => {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) { tree.forEach(node => nodes(node, out)); return out; }
  out.push(tree);
  nodes(tree.props?.children, out);
  return out;
};
const byClass = (tree, name) => nodes(tree).filter(node => typeof node.props?.className === "string" && node.props.className.split(" ").includes(name));
const click = (tree, index, props) => {
  byClass(tree, "asktool-quote-bubble")[index].props.onClick();
  return props;
};

test("one bubble per question with original question above the recorded answer", () => {
  const h = harness();
  const tree = h.render({ request: { requestId: "r", questions }, answers: [["桌面通知"], ["飞书文档"]], status: "answered" });
  const bubbles = byClass(tree, "asktool-quote-bubble");
  assert.equal(bubbles.length, 2);
  assert.equal(byClass(tree, "asktool-quote-question")[0].props.children, "提醒发到哪里比较合适？");
  assert.equal(byClass(tree, "asktool-quote-answer")[0].props.children[0].props.children, "桌面通知");
  assert.equal(byClass(tree, "asktool-quote-answer")[1].props.children[0].props.children, "飞书文档");
  assert.deepEqual(bubbles.map(b => b.props["data-status"]), ["answered", "answered"]);
  assert.equal(nodes(tree).some(node => node.type === "dialog"), false, "no dialog before a click");
});

test("unanswered and interrupted rows show status text instead of an answer", () => {
  const h = harness();
  const unanswered = h.render({ request: { requestId: "r", questions }, answers: null, status: "unanswered" });
  assert.deepEqual(byClass(unanswered, "asktool-quote-bubble").map(b => b.props["data-status"]), ["unanswered", "unanswered"]);
  assert.equal(byClass(unanswered, "asktool-quote-answer")[0].props.children, "No selection");
  const interrupted = h.render({ request: { requestId: "r", questions }, answers: null, status: "interrupted" });
  assert.equal(byClass(interrupted, "asktool-quote-answer")[0].props.children, "Interrupted");
});

test("clicking a bubble opens its dialog with every option and marks the recorded choice", () => {
  const h = harness();
  const props = { request: { requestId: "r", questions }, answers: [["桌面通知"], ["本地笔记", "补充说明"]], status: "answered" };
  click(h.render(props), 1);
  const tree = h.render(props);
  const optionRows = byClass(tree, "asktool-quote-option");
  assert.equal(optionRows.length, 3, "two declared options plus one custom answer");
  assert.deepEqual(optionRows.map(row => row.props.className.includes("is-chosen")), [false, true, true]);
  assert.equal(byClass(tree, "asktool-quote-option-label")[2].props.children, "补充说明");
  assert.equal(nodes(tree).find(node => node.type === "dialog").props["data-status"], "answered");
  assert.equal(nodes(tree).filter(node => node.type === "dialog").length, 1);
});

test("dialog descriptions and facts render for the chosen option only", () => {
  const h = harness();
  const question = {
    question: "周五复盘用哪种方式记录？",
    options: ["飞书文档", "本地笔记"],
    optionDetails: [
      { option: "飞书文档", description: "多人协作", facts: [{ label: "成本", value: "低" }] },
      { option: "本地笔记", description: "离线可见" },
    ],
  };
  const props = { request: { requestId: "r", questions: [question] }, answers: [["飞书文档"]], status: "answered" };
  click(h.render(props), 0);
  const tree = h.render(props);
  assert.equal(byClass(tree, "asktool-quote-option-desc")[0].props.children, "多人协作");
  assert.equal(byClass(tree, "asktool-quote-option-facts").length, 1);
  assert.equal(byClass(tree, "asktool-quote-option-desc").length, 1, "only the chosen option keeps its detail copy");
});
