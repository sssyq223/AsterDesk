import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as queuedPrompts from "../src/lib/queued-prompts.ts";

const require = createRequire(import.meta.url);
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/features/chat/composer/ComposerStatus.tsx");
const css = read("../src/styles/composer.css");
const anchoredSource = read("../src/components/settings/AnchoredMenu.tsx");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

function fixture(items = [prompt("q1"), prompt("q2")], extra = {}) {
  let menuId = null;
  let focusRef;
  let effects = [];
  const calls = [];
  const TooltipButton = ({ tooltip, ariaLabel, children, ...props }) =>
    React.createElement("button", { ...props, title: tooltip, "aria-label": ariaLabel }, children);
  const AnchoredMenu = ({ trigger }) => trigger({ current: null });
  const exports = {};
  new Function("require", "exports", code)((id) => {
    if (id === "react") return {
      ...React,
      useMemo: (factory) => factory(),
      useState: () => [menuId, (value) => { menuId = value; }],
      useRef: (value) => (focusRef ??= { current: value }),
      useEffect: (effect) => effects.push(effect),
    };
    if (id.endsWith("/ui")) return { TooltipButton };
    if (id.endsWith("/AnchoredMenu")) return { AnchoredMenu };
    if (id.endsWith("/icons")) return new Proxy({}, { get: (_target, name) => (props) => React.createElement("svg", { ...props, "data-icon": name }) });
    if (id.endsWith("/queued-prompts")) return queuedPrompts;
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
    const tree = exports.ComposerStatus(props);
    effects.forEach((effect) => effect());
    return tree;
  };
  const nodes = () => {
    const found = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!React.isValidElement(node)) return;
      found.push(node);
      walk(node.props.children);
      if (node.type === AnchoredMenu) walk(node.props.trigger({ current: null }));
    };
    walk(render());
    return found;
  };
  return { calls, props, render, nodes, get menuId() { return menuId; },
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
  assert.equal((html.match(/data-icon="IconTrash"/g) ?? []).length, 7);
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

test("send/remove callbacks retain IDs; edit remains the sole menu action", () => {
  const f = fixture();
  f.find("composer-queued-prompt-send-now", 1).props.onClick();
  f.find("composer-queued-prompt-remove", 1).props.onClick();
  for (const action of ["edit"]) {
    f.find("composer-queued-prompt-more", 1).props.onClick();
    assert.equal(f.menuId, "q2");
    assert.equal(f.find("composer-queued-prompt-more", 1).props["aria-expanded"], true);
    f.find(`composer-queued-prompt-${action}`, 1).props.onClick();
    assert.equal(f.menuId, null);
  }
  assert.deepEqual(f.calls, [["send", "q2"], ["remove", "q2"], ["edit", "q2"]]);
  assert.equal(f.find("composer-queued-prompt-move-up"), undefined);
  assert.equal(f.find("composer-queued-prompt-move-down"), undefined);
});

test("priority is editable/cancelable; receipt, inflight, approval and optimistic guards remain", () => {
  for (const [row, approval, sendLocked, editLocked] of [
    [prompt("q1"), false, false, false],
    [prompt("q1", { priority: 1 }), false, false, false],
    [prompt("q1", { priority: 1, queueStatus: "promoted" }), false, false, false],
    [prompt("q1", { queueStatus: "sending" }), false, true, true],
    [prompt("q1", { queueStatus: "ambiguous" }), false, false, false],
    [prompt("q1", { queueStatus: "delivered" }), false, false, false],
    [prompt("q1", { sendingNow: true }), false, true, true],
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
  const single = fixture([prompt("q1")]);
  assert.equal(single.find("composer-queued-prompt-edit").props.disabled, false);
  assert.equal(single.find("composer-queued-prompt-drag").props.disabled, true);
});

test("only one menu opens, trigger toggles, scrolling and shared close handler dismiss", () => {
  const f = fixture();
  f.find("composer-queued-prompt-more").props.onClick();
  f.find("composer-queued-prompt-more", 1).props.onClick();
  assert.equal(f.menuId, "q2");
  f.find("composer-queued-prompt-more", 1).props.onClick();
  assert.equal(f.menuId, null);
  f.find("composer-queued-prompt-more").props.onClick();
  f.find("composer-queued-prompt-menu-anchor").props.onClose();
  assert.equal(f.menuId, null);
  f.find("composer-queued-prompt-more").props.onClick();
  f.find("composer-queued-prompts").props.onScroll();
  assert.equal(f.menuId, null);
});

test("menu uses shared body portal, outside-click/Escape dismissal and fixed viewport bounds", () => {
  const menu = fixture().find("composer-queued-prompt-menu-anchor").props;
  assert.equal(menu.role, "menu");
  assert.equal(menu.side, "top");
  assert.equal(menu.align, "end");
  assert.match(anchoredSource, /createPortal\([\s\S]*?document.body/);
  assert.match(anchoredSource, /event.key !== "Escape"[\s\S]*?onClose\(\)/);
  assert.match(anchoredSource, /addEventListener\("pointerdown", onPointer, true\)/);
  assert.match(anchoredSource, /!menuRef.current\?\.contains\(target\)[\s\S]*?onClose\(\)/);
  const rule = css.match(/\.composer-queued-prompt-menu\s*\{([^}]+)\}/)[1];
  assert.match(rule, /position: fixed/);
  assert.match(rule, /max-width: calc\(100vw - 16px\)/);
  assert.match(rule, /background: var\(--ds-bg-elevated-opaque\)/);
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
  assert.match(card, /background: var\(--ds-bg-elevated-opaque\)/);
  assert.match(css, /\.composer-queued-prompts::\-webkit-scrollbar\s*\{[^}]*display: none;[^}]*width: 0;[^}]*height: 0;/);
  const row = rules("composer-queued-prompt")[0][1];
  assert.match(row, /flex: 0 0 34px/);
  assert.match(row, /border-radius: 0/);
  assert.match(row, /box-shadow: none/);
  assert.match(row, /background: transparent/);
  const text = rules("composer-queued-prompt-text")[0][1];
  assert.match(text, /min-width: 0;[\s\S]*text-overflow: ellipsis;[\s\S]*white-space: nowrap/);
  assert.match(text, /font-size: var\(--text-base\)/);
  assert.match(text, /line-height: var\(--leading-chat\)/);
  assert.match(rules("composer-queued-prompt-action")[0][1], /flex: 0 0 auto;[\s\S]*width: 28px/);
});

test("menu keyboard navigation uses enabled items and Tab dismisses", () => {
  const f = fixture();
  const previousDocument = globalThis.document;
  const buttons = Array.from({ length: 3 }, () => ({ focus() { globalThis.document.activeElement = this; } }));
  globalThis.document = { activeElement: buttons[0] };
  try {
    const key = (value) => f.find("composer-queued-prompt-menu-anchor").props.onMenuKeyDown({
      key: value, preventDefault() {}, currentTarget: {
        querySelectorAll(selector) {
          assert.equal(selector, "button:not(:disabled)");
          return buttons;
        },
      },
    });
    key("ArrowDown");
    assert.equal(globalThis.document.activeElement, buttons[1]);
    key("End");
    assert.equal(globalThis.document.activeElement, buttons[2]);
    key("ArrowDown");
    assert.equal(globalThis.document.activeElement, buttons[0]);
    key("ArrowUp");
    assert.equal(globalThis.document.activeElement, buttons[2]);
    key("Home");
    assert.equal(globalThis.document.activeElement, buttons[0]);
    f.find("composer-queued-prompt-more").props.onClick();
    key("Tab");
    assert.equal(f.menuId, null);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("scroll and edit close without restoring focus; Escape close still restores after reopening", () => {
  const f = fixture();
  const menu = () => f.find("composer-queued-prompt-menu-anchor").props;
  const open = () => f.find("composer-queued-prompt-more").props.onClick();
  for (const action of [
    () => f.find("composer-queued-prompts").props.onScroll(),
    () => f.find("composer-queued-prompt-edit").props.onClick(),
  ]) {
    open();
    assert.equal(menu().open, true);
    action();
    assert.equal(menu().open, false);
    assert.equal(menu().restoreFocus, false);
    open();
    assert.equal(menu().restoreFocus, true);
    menu().onClose(); // AnchoredMenu routes Escape through this callback.
    assert.equal(menu().open, false);
    assert.equal(menu().restoreFocus, true);
  }
  assert.deepEqual(f.calls, [["edit", "q1"]]);
});

test("receipt rows stay actionable and reconcile before mutation", () => {
  for (const lock of [{ queueStatus: "sending" }, { queueStatus: "ambiguous" }, { queueStatus: "delivered" }, { sendingNow: true }]) {
    const f = fixture([prompt("q1", lock)]);
    const receipt = lock.queueStatus === "ambiguous" || lock.queueStatus === "delivered";
    const trigger = () => f.find("composer-queued-prompt-more").props;
    const menu = () => f.find("composer-queued-prompt-menu-anchor").props;
    assert.equal(trigger().disabled, !receipt);
    if (!receipt) continue;
    trigger().onClick();
    assert.equal(menu().open, true);
    f.props.queuedPrompts = [prompt("q1", { queueStatus: "sending" })];
    assert.equal(menu().open, false);
    assert.equal(trigger().disabled, true);
  }
});

test("drag uses only queue MIME, drops before/after target, and rejects files/cross-session/locked rows", () => {
  const f = fixture([prompt("q1"), prompt("q2"), prompt("q3")]);
  const data = new Map();
  const dataTransfer = {
    get types() { return [...data.keys()]; },
    clearData() { data.clear(); }, setData(key, value) { data.set(key, value); },
    getData(key) { return data.get(key) ?? ""; },
  };
  const event = { dataTransfer, preventDefault() {}, stopPropagation() {}, clientY: 2,
    currentTarget: { dataset: {}, getBoundingClientRect: () => ({ top: 0, height: 34 }) } };
  f.find("composer-queued-prompt-drag", 2).props.onDragStart(event);
  assert.deepEqual(dataTransfer.types, [queuedPrompts.QUEUE_DRAG_MIME]);
  assert.equal(dataTransfer.effectAllowed, "move");
  f.find("composer-queued-prompt").props.onDrop(event);
  assert.deepEqual(f.calls.pop(), ["move", "q3", { sessionId: "s1", targetId: "q1", placement: "before" }]);
  event.clientY = 30;
  f.find("composer-queued-prompt", 1).props.onDrop(event);
  assert.deepEqual(f.calls.pop(), ["move", "q3", { sessionId: "s1", targetId: "q2", placement: "after" }]);
  f.find("composer-queued-prompt-drag", 0).props.onDragStart(event);
  f.find("composer-queued-prompts-drop-end").props.onDrop(event);
  assert.deepEqual(f.calls.pop(), ["move", "q1", { sessionId: "s1", targetId: "q3", placement: "after" }]);
  f.find("composer-queued-prompt-drag", 0).props.onDragStart(event);
  f.find("composer-queued-prompt", 1).props.onDrop(event);
  assert.deepEqual(f.calls.pop(), ["move", "q1", { sessionId: "s1", targetId: "q2", placement: "after" }]);
  data.set(queuedPrompts.QUEUE_DRAG_MIME, JSON.stringify({ sessionId: "s2", id: "q3" }));
  f.find("composer-queued-prompt").props.onDrop(event);
  data.set(queuedPrompts.QUEUE_DRAG_MIME, "invalid JSON");
  f.find("composer-queued-prompt").props.onDrop(event);
  data.clear(); data.set("Files", "file");
  f.find("composer-queued-prompt").props.onDrop(event);
  assert.equal(f.calls.length, 0);
  for (const lock of [{ priority: 1 }, { sendingNow: true }, { id: "pending:1" }]) {
    f.props.queuedPrompts[0] = prompt("q1", lock);
    f.find("composer-queued-prompt-drag", 2).props.onDragStart(event);
    f.find("composer-queued-prompt").props.onDrop(event);
    assert.equal(f.calls.length, 0);
  }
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
