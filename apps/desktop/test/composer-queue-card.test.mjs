import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as sharedQueue from "@asterdesk/chat-ui/transcript";
import * as queuedPrompts from "../src/lib/queued-prompts.ts";

const require = createRequire(import.meta.url);
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/features/chat/composer/ComposerStatus.tsx");
const css = read("../../../packages/chat-ui/src/queued-prompts.css");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

function fixture(items = [prompt("q1"), prompt("q2")], extra = {}) {
  const states = [], refs = [];
  let stateIndex = 0, refIndex = 0;
  let effects = [];
  const calls = [];
  const TooltipButton = ({ tooltip, ariaLabel, children, ...props }) =>
    React.createElement("button", { ...props, title: tooltip, "aria-label": ariaLabel }, children);
  const exports = {};
  new Function("require", "exports", code)((id) => {
    if (id === "react") return {
      ...React,
      useMemo: (factory) => factory(),
      useState: (initial) => {
        const index = stateIndex++;
        if (!(index in states)) states[index] = initial;
        return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
      },
      useRef: (value) => { const index = refIndex++; return refs[index] ??= { current: value }; },
      useEffect: (effect) => effects.push(effect),
    };
    if (id === "@asterdesk/chat-ui/transcript") return sharedQueue;
    if (id.endsWith("/ui")) return { TooltipButton };
    if (id.endsWith("/icons")) return new Proxy({}, { get: (_target, name) => (props) => React.createElement("svg", { ...props, "data-icon": name }) });
    if (id.endsWith("/queued-prompts")) return queuedPrompts;
    if (id === "./hooks/useQueuedCollaborationMessages") return { useQueuedCollaborationMessages: () => ({ items: [], cancellingIds: new Set() }) };
    return require(id);
  }, exports);
  const props = {
    t: (key) => key, queuedPrompts: items, approvalPending: false,
    enhancementError: null, droppedDirectories: [],
    removeQueuedPrompt: (id) => calls.push(["remove", id]),
    editQueuedPrompt: (id) => calls.push(["edit", id]),
    moveQueuedPrompt: async (id, direction) => calls.push(["move", id, direction]),
    sendQueuedNow: async (id) => calls.push(["send", id]), ...extra,
  };
  const render = () => {
    effects = [];
    stateIndex = refIndex = 0;
    const tree = exports.ComposerStatus(props);
    effects.forEach((effect) => effect());
    return tree;
  };
  const nodes = () => {
    const found = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!React.isValidElement(node)) return;
      if (node.type === sharedQueue.QueuedPromptList || node.type === sharedQueue.QueuedPromptRow) {
        walk(node.type(node.props));
        return;
      }
      found.push(node);
      walk(node.props.children);
    };
    walk(render());
    return found;
  };
  return { calls, props, render, nodes,
    find: (className, index = 0) => nodes().filter((node) => node.props.className?.split(" ").includes(className))[index],
  };
}
function prompt(id, extra = {}) {
  return { id, sessionId: "s1", content: `Long queued message ${id} <text>`, draft: { text: "", fileReferences: [] }, ...extra };
}

test("queue renders one list with a drag handle, three actions and full titles", () => {
  const f = fixture(Array.from({ length: 7 }, (_, i) => prompt(`q${i}`)));
  const html = renderToStaticMarkup(f.render());
  assert.equal((html.match(/role="list"/g) ?? []).length, 1);
  assert.equal((html.match(/role="listitem"/g) ?? []).length, 7);
  assert.equal((html.match(/<button/g) ?? []).length, 28);
  assert.equal((html.match(/lucide-trash-2/g) ?? []).length, 7);
  assert.equal((html.match(/lucide-pencil/g) ?? []).length, 7);
  assert.doesNotMatch(html, /composer-queued-prompt-more|composer-queued-prompt-menu/);
  assert.equal((html.match(/draggable="true"/g) ?? []).length, 7);
  assert.match(html, /title="Long queued message q0 &lt;text&gt;"/);
  assert.match(html, /aria-label="chat.sendNow"/);
  assert.doesNotMatch(html, /steering|goal|composer-image|moveQueuedPromptUp/);
  assert.equal(renderToStaticMarkup(fixture([]).render()), "");
});

test("attachment-only and empty rows retain the existing label fallback", () => {
  const f = fixture([prompt("q1", { content: " ", draft: { fileReferences: [{ name: "picture.png" }] } }), prompt("q2", { content: "" })]);
  assert.equal(f.find("composer-queued-prompt-text").props.title, "picture.png");
  assert.equal(f.find("composer-queued-prompt-text", 1).props.title, "chat.queuedPromptEmpty");
});

test("send/remove/edit callbacks retain IDs; edit is a direct action", () => {
  const f = fixture();
  f.find("composer-queued-prompt-send-now", 1).props.onClick();
  f.find("composer-queued-prompt-remove", 1).props.onClick();
  f.find("composer-queued-prompt-edit", 1).props.onClick();
  assert.deepEqual(f.calls, [["send", "q2"], ["remove", "q2"], ["edit", "q2"]]);
  assert.equal(f.find("composer-queued-prompt-move-up"), undefined);
  assert.equal(f.find("composer-queued-prompt-move-down"), undefined);
});

test("priority is editable/cancelable; receipts remain actionable and inflight rows stay hidden", () => {
  for (const [row, approval, sendLocked, editLocked] of [
    [prompt("q1"), false, false, false],
    [prompt("q1", { priority: 1 }), false, false, false],
    [prompt("q1", { priority: 1, queueStatus: "promoted" }), false, false, false],
    [prompt("q1", { queueStatus: "ambiguous" }), false, false, false],
    [prompt("q1", { queueStatus: "delivered" }), false, false, false],
    [prompt("pending:1"), false, false, false],
    [prompt("q1"), true, true, false],
  ]) {
    const f = fixture([row, prompt("q2")], { approvalPending: approval });
    assert.equal(f.find("composer-queued-prompt-send-now").props.disabled, sendLocked);
    for (const action of ["edit", "remove"]) {
      assert.equal(f.find(`composer-queued-prompt-${action}`).props.disabled, editLocked);
    }
    assert.equal(f.find("composer-queued-prompt").props["aria-busy"], Boolean(row.sendingNow) || row.queueStatus === "sending");
    assert.equal(f.find("composer-queued-prompt-drag").props.disabled, editLocked || row.priority !== undefined || row.queueStatus === "ambiguous" || row.queueStatus === "delivered");
    if (row.queueStatus === "delivered") assert.equal(f.find("composer-queued-prompt-send-now").props.ariaLabel, "chat.steeringCleanupPending");
    if (row.sendingNow) assert.equal(f.find("composer-queued-prompt-send-now").props.ariaLabel, "chat.steeringSubmitting");
  }
  for (const inflight of [
    prompt("q1", { queueStatus: "sending" }),
    prompt("q1", { sendingNow: true }),
  ]) {
    const f = fixture([inflight]);
    assert.equal(f.find("composer-queued-prompt"), undefined);
  }
  const single = fixture([prompt("q1")]);
  assert.equal(single.find("composer-queued-prompt-edit").props.disabled, false);
  assert.equal(single.find("composer-queued-prompt-drag").props.disabled, true);
});

test("receipt cards visibly distinguish unconfirmed delivery from accepted cleanup", () => {
  for (const [queueStatus, key] of [["ambiguous", "chat.queueReceiptUnconfirmed"], ["delivered", "chat.queueReceiptAccepted"]]) {
    const f = fixture([prompt("receipt", { queueStatus })]);
    const label = f.find("composer-queued-prompt-text");
    const html = renderToStaticMarkup(label);
    assert.ok(html.includes(`<span role="status">${key} · </span>`));
    assert.equal(label.props.title, `${key} · Long queued message receipt <text>`);
    assert.equal(f.calls.length, 0, "rendering a receipt must never retry delivery");
    assert.equal(f.find("composer-queued-prompt-send-now").props.disabled, false);
  }
  assert.doesNotMatch(renderToStaticMarkup(fixture([prompt("ordinary")]).render()), /queueReceipt/);
});

test("queue CSS has one owner, compact shadowless rows and bounded scrolling above shell", () => {
  const rules = (selector) => [...css.matchAll(new RegExp(`^\\.${selector}\\s*\\{([^}]+)\\}`, "gm"))];
  for (const selector of ["composer-queued-prompts", "composer-queued-prompt", "composer-queued-prompt-text"]) assert.equal(rules(selector).length, 1);
  const card = rules("composer-queued-prompts")[0][1];
  assert.match(card, /gap: 0/);
  assert.match(card, /width: calc\(100% - 24px\)/);
  assert.match(card, /margin: 0 12px 4px/);
  // Bounded scrolling only; queue-block-scroll.test.mjs owns the exact
  // whole-row value and the snap contract.
  assert.match(card, /max-height: \d+px/);
  assert.match(card, /overflow-y: auto/);
  assert.match(card, /background: var\(--ds-bg-elevated-opaque, var\(--surface\)\)/);
  assert.match(css, /\.composer-queued-prompts::\-webkit-scrollbar\s*\{[^}]*display: none;[^}]*width: 0;[^}]*height: 0;/);
  const row = rules("composer-queued-prompt")[0][1];
  assert.match(row, /flex: 0 0 34px/);
  assert.match(row, /border-radius: 0/);
  assert.match(row, /box-shadow: none/);
  assert.match(row, /background: transparent/);
  const text = rules("composer-queued-prompt-text")[0][1];
  assert.match(text, /min-width: 0;[\s\S]*text-overflow: ellipsis;[\s\S]*white-space: nowrap/);
  assert.match(text, /font-size: var\(--text-base, 14px\)/);
  assert.match(text, /line-height: var\(--leading-chat, 1.5\)/);
  assert.match(rules("composer-queued-prompt-action")[0][1], /flex: 0 0 auto;[\s\S]*width: 28px/);
});

test("receipt rows stay actionable and reconcile before mutation", () => {
  for (const lock of [{ queueStatus: "ambiguous" }, { queueStatus: "delivered" }]) {
    const f = fixture([prompt("q1", lock)]);
    assert.equal(f.find("composer-queued-prompt-edit").props.disabled, false);
    f.props.queuedPrompts = [prompt("q1", { queueStatus: "sending" })];
    assert.equal(f.find("composer-queued-prompt"), undefined);
  }
});

test("drag uses only queue MIME, drops before/after target, and rejects files/cross-session/locked rows", async () => {
  const f = fixture([prompt("q1"), prompt("q2"), prompt("q3")]);
  const data = new Map();
  const dataTransfer = {
    get types() { return [...data.keys()]; },
    clearData() { data.clear(); }, setData(key, value) { data.set(key, value); },
    getData(key) { return data.get(key) ?? ""; },
  };
  const event = { dataTransfer, clientY: 12, preventDefault() {}, stopPropagation() {}, currentTarget: {
    dataset: {}, getBoundingClientRect: () => ({ top: 10, height: 34 }),
  } };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  f.find("composer-queued-prompt-drag", 2).props.onDragStart(event);
  assert.deepEqual(dataTransfer.types, [queuedPrompts.QUEUE_DRAG_MIME]);
  assert.equal(dataTransfer.effectAllowed, "move");
  f.find("composer-queued-prompt").props.onDragOver(event);
  f.find("composer-queued-prompt").props.onDrop(event);
  await settle();
  assert.deepEqual(f.calls.pop(), ["move", "q3", { sessionId: "s1", targetId: "q1", placement: "before" }]);
  event.clientY = 43;
  f.find("composer-queued-prompt-drag", 0).props.onDragStart(event);
  const end = f.nodes().find((node) => node.props["data-testid"] === "queued-prompt-drop-end");
  end.props.onDragOver(event);end.props.onDrop(event);
  await settle();
  assert.deepEqual(f.calls.pop(), ["move", "q1", { sessionId: "s1", targetId: "q3", placement: "after" }]);
  f.find("composer-queued-prompt-drag", 0).props.onDragStart(event);
  f.find("composer-queued-prompt", 1).props.onDragOver(event);
  f.find("composer-queued-prompt", 1).props.onDrop(event);
  await settle();
  assert.deepEqual(f.calls.pop(), ["move", "q1", { sessionId: "s1", targetId: "q2", placement: "after" }]);
  data.set(queuedPrompts.QUEUE_DRAG_MIME, JSON.stringify({ sessionId: "other", id: "q3" }));
  f.find("composer-queued-prompt").props.onDragOver(event);f.find("composer-queued-prompt").props.onDrop(event);
  await settle();assert.equal(f.calls.length, 0);
  data.clear(); data.set("Files", "");
  f.find("composer-queued-prompt").props.onDragOver(event);f.find("composer-queued-prompt").props.onDrop(event);
  await settle();assert.equal(f.calls.length, 0);
  assert.equal(fixture([prompt("priority", { priority: 0 })]).find("composer-queued-prompt-drag").props.draggable, false);
  assert.equal(fixture([prompt("delivered", { queueStatus: "delivered" })]).find("composer-queued-prompt-drag").props.draggable, false);

});

test("handle keyboard Alt+arrows sends a session-scoped target move", () => {
  const f = fixture();
  const key = (key, altKey = true) => f.find("composer-queued-prompt-drag", 1).props.onKeyDown({ key, altKey, preventDefault() {} });
  key("ArrowUp", false);
  key("ArrowDown"); // Last row boundary.
  assert.equal(f.calls.length, 0);
  key("ArrowUp");
  assert.deepEqual(f.calls, [["move", "q2", { sessionId: "s1", targetId: "q1", placement: "before" }]]);
});

test("Ctrl+Enter transport mirrors do not flash in the queue; fallback and receipts remain visible", () => {
  const hidden = prompt("immediate", { presentedInTranscript: true, sendingNow: true });
  assert.equal(renderToStaticMarkup(fixture([hidden]).render()), "");
  const f = fixture([prompt("ordinary"), hidden]);
  const html = renderToStaticMarkup(f.render());
  assert.equal((html.match(/role="listitem"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /Long queued message immediate/);
  assert.equal(f.find("composer-queued-prompt-drag").props.disabled, true);
  for (const queueStatus of ["queued", "ambiguous", "delivered"]) {
    const shown = fixture([{ ...hidden, presentedInTranscript: false, sendingNow: false, queueStatus }]);
    assert.equal((renderToStaticMarkup(shown.render()).match(/role="listitem"/g) ?? []).length, 1);
  }
});


test("collaboration deliveries never receive user queue controls", () => {
  const callback = prompt("callback", { sessionMessageId: "delivery-id", content: '{"error":null,"result":"finished"}' });
  assert.equal(renderToStaticMarkup(fixture([callback]).render()), "");
  const user = prompt("user-json", { content: '{"error":null,"result":"my input"}' });
  const f = fixture([callback, user]);
  const html = renderToStaticMarkup(f.render());
  assert.doesNotMatch(html, /finished/);
  assert.match(html, /my input/);
  assert.equal((html.match(/class="composer-queued-prompt-text"/g) ?? []).length, 1);
  f.find("composer-queued-prompt-remove").props.onClick();
  assert.deepEqual(f.calls, [["remove", "user-json"]]);
  assert.equal(callback.content, '{"error":null,"result":"finished"}');
});
