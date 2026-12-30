import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { sessionMessageDisplayText } from "@asterdesk/shared";

const base = new URL("../src/features/chat/transcript/", import.meta.url);
const sources = Object.fromEntries(["MessageRow", "MessageDeleteDialog", "menu-items"].map(name => [name,
  ts.transpileModule(readFileSync(new URL(`${name}.tsx`, base), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText,
]));

function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.actions), ...nodes(tree.props?.content)];
}

function harness({ role = "user", sessionMessage, assistant = false, running = false } = {}) {
  const message = { id: "m", role, content: "Fixture", sessionMessage };
  const calls = [], listeners = new Set();
  let resolve, menu;
  const pending = new Promise(done => { resolve = done; });
  const state = { activeSessionId: "s", isRunning: false, runningSessions: {}, sessions: [{ id: "s" }], messages: [message],
    deleteMessage: id => { calls.push([state.activeSessionId, id]); return pending; },
    editUserMessage: async (id, content, attachments) => { calls.push(["edit", id, content, attachments]); return true; } };
  const store = selector => selector(state);
  store.getState = () => state;
  store.subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  const document = { body: { style: { overflow: "auto" } } };
  const focusable = () => ({ isConnected: true, focus() { document.activeElement = this; } });
  const trigger = focusable(); trigger.focus();
  let active;
  const react = {
    memo: component => component, useContext: () => assistant, useMemo: fn => fn(), useId: () => "delete-dialog",
    useState(value) {
      const owner = active, index = owner.index++;
      if (!(index in owner.slots)) owner.slots[index] = value;
      return [owner.slots[index], next => { owner.slots[index] = next; }];
    },
    useRef(value) {
      const owner = active, index = owner.index++;
      return owner.slots[index] ??= { current: value };
    },
    useEffect(fn, deps) {
      const owner = active, index = owner.index++, old = owner.slots[index];
      if (old && deps.every((value, i) => Object.is(value, old.deps[i]))) return;
      owner.effects.push(() => { old?.cleanup?.(); owner.slots[index] = { deps, cleanup: fn() }; });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    "../HostUiSlots": { HostUiSlots: "host-ui-slots" },
    "./AssistantReadReceipt": { AssistantReadReceipt: "assistant-receipt", AssistantReadReceiptContext: {} },
    "../../../lib/chat-timestamps": { formatChatTimestamp: () => "" },
    react, "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "react-i18next": { useTranslation: () => ({ t: key => key }) },
    "../../../stores/app-store": { useAppStore: store },
    "../../../components/ui": { Button: "button", TooltipButton: "button", portalOverlay: node => node },
    "../../../components/icons": new Proxy({}, { get: (_, name) => name }),
    "../../../lib/blocking-overlay": { useBlockingOverlay() {} },
    "../../../lib/assistant-presentation": { AssistantPresentationContext: {} },
    "../../../lib/session-message-display": { sessionMessageDisplayText },
    "../../../lib/chat-links": { splitChatText: () => [] },
    "../../../hooks/use-preview-target": { useOpenChatFileRef: () => () => {} },
    "../../../components/Markdown": { Markdown: "markdown" },
    "../../sessions/SessionReferenceText": { SessionReferenceText: "session-reference-text" },
    "../../../components/ChatTimestamp": { ChatTimestamp: "timestamp" },
    "@asterdesk/chat-ui/transcript": { MessageFrame: "frame" },
    "./AssistantTimeMarker": { AssistantTimeMarker: "marker", useConversationMessageSpacing: () => false },
    "./SessionMessageOrigin": { SessionMessageOrigin: "origin" },
    "./CollapsibleMessageText": { CollapsibleMessageText: "collapsible-message-text" },
    "./shared": { CopyButton: "copy", LinkifiedText: "text", FileRefChip: "file", MessageAttachmentImage: "image" },
    "./TranscriptMenu": { useChatTextActions: () => ({}), useTranscriptMenu: () => (_event, next) => { menu = next; } },
  };
  function load(name) {
    const module = { exports: {} };
    new Function("require", "exports", "module", "document", sources[name])(id => {
      assert.ok(id in modules, id); return modules[id];
    }, module.exports, module, document);
    return module.exports;
  }
  modules["./MessageDeleteDialog"] = load("MessageDeleteDialog");
  modules["./menu-items"] = load("menu-items");
  const { MessageRow } = load("MessageRow");
  const rowOwner = { slots: [], effects: [] }, dialogOwner = { slots: [], effects: [] };
  const hookOwner = { slots: [], effects: [] };
  let element;
  function render(owner, fn) {
    active = owner; owner.index = 0;
    const tree = fn();
    for (const effect of owner.effects.splice(0)) effect();
    return tree;
  }
  const row = () => render(rowOwner, () => MessageRow({ message, isRunning: running }));
  function dialog(override) {
    element = override ?? nodes(row()).find(node => typeof node.type === "function");
    if (!element) return null;
    // Attach a minimal focus surface before effects, as React does on commit.
    const tree = render(dialogOwner, () => {
      const tree = element.type(element.props);
      const section = tree.props.children;
      const buttons = nodes(section).filter(node => node.type === "button");
      for (const button of buttons) button.dom = focusable();
      section.props.ref.current = { ...focusable(), querySelector: () => buttons[0].dom,
        querySelectorAll: () => buttons.filter(button => !button.props.disabled).map(button => button.dom) };
      return tree;
    });
    const section = tree.props.children, buttons = nodes(section).filter(node => node.type === "button");
    return { tree, section, cancel: buttons[0], confirm: buttons[1] };
  }
  function entry(kind) {
    const tree = row();
    if (kind === "button") return nodes(tree).find(node => node.props?.className === "copy-btn icon danger");
    const frame = nodes(tree).find(node => node.type === "frame");
    menu = null;
    frame.props.rowProps.onContextMenu({ currentTarget: { querySelector: () => null } });
    const item = menu?.items.find(item => item.id === "delete");
    return item && { props: { onClick: item.onSelect, disabled: item.disabled } };
  }
  function open(kind = "button") { entry(kind)?.props.onClick(); return dialog(); }
  const update = patch => { Object.assign(state, patch); for (const listener of listeners) listener(); };
  const unmount = () => { for (const slot of dialogOwner.slots) slot?.cleanup?.(); };
  return { state, message, calls, open, entry, dialog, update, resolve, document, trigger, unmount, row,
    request: () => render(hookOwner, () => modules["./MessageDeleteDialog"].useMessageDeleteConfirmation(message, false)),
    get listenerCount() { return listeners.size; } };
}

for (const kind of ["button", "menu"]) {
  test(`${kind}: opening and cancelling never delete; only confirmation submits once`, async () => {
    const h = harness(), ui = h.open(kind);
    assert.ok(ui); assert.deepEqual(h.calls, []);
    assert.equal(ui.section.props.role, "alertdialog");
    assert.equal(ui.section.props["aria-modal"], "true");
    assert.equal(ui.cancel.props.children, "common.cancel");
    assert.equal(ui.confirm.props.children, "chat.deleteMessageConfirm");
    ui.cancel.props.onClick(); ui.confirm.props.onClick();
    assert.deepEqual(h.calls, []); assert.equal(h.dialog(), null);
    h.unmount();
    const next = harness(), confirmed = next.open(kind);
    confirmed.confirm.props.onClick(); confirmed.confirm.props.onClick(); confirmed.cancel.props.onClick();
    assert.deepEqual(next.calls, [["s", "m"]]);
    assert.equal(next.document.activeElement, confirmed.section.props.ref.current);
    const busy = next.dialog(); assert.equal(busy.confirm.props.disabled, true); assert.equal(busy.cancel.props.disabled, true);
    next.resolve(); await new Promise(done => setImmediate(done));
    assert.equal(next.dialog(), null);
  });
}

test("Escape, backdrop and unmount invalidate stale confirmation and restore focus", () => {
  for (const dismiss of [ui => ui.section.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} }),
    ui => ui.tree.props.onClick(), (_ui, h) => h.unmount()]) {
    const h = harness(), ui = h.open();
    assert.equal(h.document.activeElement, ui.cancel.dom);
    dismiss(ui, h); ui.confirm.props.onClick(); assert.deepEqual(h.calls, []);
    h.unmount(); assert.equal(h.listenerCount, 0);
    assert.equal(h.document.activeElement, h.trigger); assert.equal(h.document.body.style.overflow, "auto");
  }
});

test("Tab and Shift+Tab stay inside the dialog", () => {
  const h = harness(), ui = h.open();
  const key = shiftKey => ui.section.props.onKeyDown({ key: "Tab", shiftKey, preventDefault() {}, stopPropagation() {} });
  key(true); assert.equal(h.document.activeElement, ui.confirm.dom);
  key(false); assert.equal(h.document.activeElement, ui.cancel.dom);
  h.unmount();
});

test("session switches (including away/back with the same message ID), removal and running invalidate confirmation", () => {
  for (const change of [
    h => h.update({ activeSessionId: "other", messages: [{ ...h.message }] }),
    h => { h.update({ activeSessionId: "other" }); h.update({ activeSessionId: "s" }); },
    h => h.update({ messages: [] }), h => h.update({ isRunning: true }),
    h => h.update({ runningSessions: { s: true } }),
    h => h.update({ sessions: [{ id: "s", readOnlyReason: "Read only" }] }),
  ]) {
    const h = harness(), ui = h.open(); change(h); ui.confirm.props.onClick();
    assert.deepEqual(h.calls, []); assert.equal(h.dialog(), null); h.unmount();
  }
});

test("pending deletion announces progress and a failed deletion remains retryable", async () => {
  const h = harness();
  const ui = h.open();
  ui.confirm.props.onClick();
  const pending = h.dialog();
  assert.equal(pending.section.props["aria-busy"], true);
  assert.equal(pending.confirm.props.children, "common.deleting");
  h.state.error = "Could not write session history";
  h.resolve();
  await new Promise(done => setImmediate(done));
  const failed = h.dialog();
  assert.ok(failed, "failure retains the confirmation dialog");
  assert.equal(failed.section.props["aria-busy"], undefined);
  assert.equal(failed.confirm.props.disabled, false);
  assert.ok(nodes(failed.tree).some(node => node.props?.role === "alert"
    && node.props.children === h.state.error));
  h.state.error = null;
  failed.confirm.props.onClick();
  assert.equal(h.calls.length, 2);
  await new Promise(done => setImmediate(done));
  assert.equal(h.dialog(), null);
  h.unmount();
});

test("confirmation rechecks session and message even before subscription/render notifications", () => {
  for (const patch of [{ activeSessionId: "other" }, { messages: [] }, { isRunning: true }]) {
    const h = harness(), ui = h.open(); Object.assign(h.state, patch);
    ui.confirm.props.onClick(); assert.deepEqual(h.calls, []); h.unmount();
  }
});

test("stale menu callback cannot open a confirmation in another session", () => {
  const h = harness(), entry = h.entry("menu"); h.update({ activeSessionId: "other" });
  entry.props.onClick(); assert.equal(h.dialog(), null); assert.deepEqual(h.calls, []);
});

test("running, assistant presentation and read-only sessions keep mutation unavailable", () => {
  for (const kind of ["button", "menu"]) {
    const running = harness({ running: true }); assert.equal(running.entry(kind).props.disabled, true); assert.equal(running.open(kind), null);
    for (const options of [{ assistant: true }, { role: "assistant" }]) {
      assert.equal(harness(options).entry(kind), undefined);
    }
    for (const patch of [{ activeSessionId: "native-pi:fixture" }, { sessions: [{ id: "s", readOnlyReason: "Read only" }] }]) {
      const h = harness(); h.update(patch); assert.equal(h.open(kind), null); assert.deepEqual(h.calls, []);
    }
  }
});

test("description follows the role without adding new non-user delete entry points", () => {
  for (const role of ["user", "assistant"]) {
    const h = harness({ role }); h.request().request();
    const element = h.request().dialog;
    assert.ok(element);
    const ui = h.dialog(element);
    const description = role === "user" ? "chat.deleteUserMessageDescription" : "chat.deleteMessageDescription";
    assert.ok(nodes(ui.tree).some(node => node.props?.children === description));
    h.unmount();
  }
});

test("store-reported failure stays visible in the confirmation without clearing the existing error", async () => {
  const h = harness();
  h.state.deleteMessage = async id => { h.calls.push([h.state.activeSessionId, id]); h.state.error = "disk unavailable"; };
  const ui = h.open(); ui.confirm.props.onClick(); await new Promise(done => setImmediate(done));
  const failed = h.dialog();
  assert.ok(failed);
  assert.ok(nodes(failed.tree).some(node => node.props?.role === "alert" && node.props.children === "disk unavailable"));
  assert.equal(h.state.error, "disk unavailable"); assert.deepEqual(h.calls, [["s", "m"]]);
  failed.cancel.props.onClick();
  assert.equal(h.dialog(), null);
  h.unmount();
});


test("received task, message and completion rows support confirmed deletion from button and menu", async () => {
  for (const kind of ["task", "message", "completion"]) for (const entry of ["button", "menu"]) {
    const h = harness({ sessionMessage: { kind, messageId: "receipt" } });
    const ui = h.open(entry); assert.ok(ui);
    ui.confirm.props.onClick(); assert.deepEqual(h.calls, [["s", "m"]]);
    h.resolve(); await new Promise(done => setImmediate(done)); h.unmount();
  }
});

test("editing a completion starts with its readable report and submits through normal human edit", async () => {
  const h = harness({ sessionMessage: { kind: "completion", sourceSessionId: "worker", replyToMessageId: "task" } });
  h.message.content = JSON.stringify({ sessionId: "worker", messageId: "task", status: "completed", result: "Readable report" });
  nodes(h.row()).find(node => node.props?.ariaLabel === "chat.editMessage").props.onClick();
  const textarea = nodes(h.row()).find(node => node.type === "textarea");
  assert.equal(textarea.props.value, "Readable report");
  textarea.props.onChange({ target: { value: "My correction" } });
  nodes(h.row()).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  await new Promise(done => setImmediate(done));
  assert.deepEqual(h.calls, [["edit", "m", "My correction", []]]);
  assert.ok(!nodes(h.row()).some(node => node.type === "form"));
  assert.equal(h.message.sessionMessage.sourceSessionId, "worker");
});
