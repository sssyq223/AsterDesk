import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";

const t = (key) => key;
const noop = () => {};
const actions = { copyText: noop, selectText: noop };

function loadMenuItems() {
  const file = new URL("../src/features/chat/transcript/menu-items.tsx", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: file.pathname,
  });
  const imports = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "i18next": {},
    "../../../components/ContextMenu": {},
    "../../../components/icons": new Proxy({}, { get: () => () => null }),
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unmocked menu-item dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}

const {
  userMessageMenuItems,
  assistantTurnMenuItems,
  conversationMenuItems,
} = loadMenuItems();

const ids = (items) => items.map((item) => item.id);

test("a user message menu offers copy, select, edit, and a separated delete", () => {
  const items = userMessageMenuItems({
    t,
    text: "Fix the crash",
    selectTarget: null,
    editable: true,
    running: false,
    revision: null,
    actions,
    onEdit: noop,
    onDelete: noop,
    onActivateRevision: noop,
  });
  assert.deepEqual(ids(items), ["copy", "select-text", "edit", "delete"]);
  assert.equal(items.find((item) => item.id === "edit").separatorBefore, true);
  assert.equal(items.find((item) => item.id === "delete").danger, true);
  assert.equal(items.find((item) => item.id === "delete").separatorBefore, true);
});

test("a session-relayed user message cannot be edited or deleted", () => {
  const items = userMessageMenuItems({
    t,
    text: "Review the changes",
    selectTarget: null,
    editable: false,
    running: false,
    revision: null,
    actions,
    onEdit: noop,
    onDelete: noop,
    onActivateRevision: noop,
  });
  assert.deepEqual(ids(items), ["copy", "select-text"]);
});

test("an image-only user message still offers copy", () => {
  const items = userMessageMenuItems({
    t,
    text: "",
    selectTarget: { matches: () => false, querySelector: () => ({}) },
    editable: false,
    running: false,
    revision: null,
    actions: { ...actions, copyTextWithImages: noop },
    onEdit: noop,
    onDelete: noop,
    onActivateRevision: noop,
  });
  assert.deepEqual(ids(items), ["copy"]);
});

test("a running turn disables edit, delete, and revision navigation", () => {
  const items = userMessageMenuItems({
    t,
    text: "Try again",
    selectTarget: null,
    editable: true,
    running: true,
    revision: { count: 3, active: 2 },
    actions,
    onEdit: noop,
    onDelete: noop,
    onActivateRevision: noop,
  });
  assert.deepEqual(ids(items), [
    "copy",
    "select-text",
    "edit",
    "revision-previous",
    "revision-next",
    "delete",
  ]);
  for (const id of ["edit", "delete", "revision-previous", "revision-next"]) {
    assert.equal(items.find((item) => item.id === id).disabled, true, id);
  }
});

test("a completed assistant turn offers copy, select, regenerate, branch, and SideAsk", () => {
  const items = assistantTurnMenuItems({
    t,
    answer: "Patched main.ts.",
    selectTarget: null,
    complete: true,
    actions,
    onRegenerate: noop,
    onBranch: noop,
  });
  assert.deepEqual(ids(items), ["copy", "select-text", "regenerate", "branch", "sideask"]);
  assert.equal(items.find((item) => item.id === "regenerate").separatorBefore, true);
});

test("a streaming assistant turn without a settled answer offers no items", () => {
  const items = assistantTurnMenuItems({
    t,
    answer: "",
    selectTarget: null,
    complete: false,
    actions,
    onRegenerate: noop,
    onBranch: noop,
  });
  assert.deepEqual(ids(items), []);
});

test("the conversation menu copies the thread and keeps scroll actions", () => {
  const items = conversationMenuItems({
    t,
    conversation: "You:\nHi",
    scrollRef: { current: null },
    contentRef: { current: null },
    actions,
    onReturnToLatest: noop,
  });
  assert.deepEqual(ids(items), [
    "copy-conversation",
    "select-conversation",
    "scroll-top",
    "scroll-bottom",
  ]);
  assert.equal(items.find((item) => item.id === "copy-conversation").disabled, false);
});

test("an empty conversation disables copy instead of writing a blank clipboard", () => {
  const items = conversationMenuItems({
    t,
    conversation: "",
    scrollRef: { current: null },
    contentRef: { current: null },
    actions,
    onReturnToLatest: noop,
  });
  assert.equal(items.find((item) => item.id === "copy-conversation").disabled, true);
});


test("assistant withdrawal is opt-in, keeps the assistant menu focused on withdraw, copy and optional follow-up", () => {
  const base = { t, conversation: "test", scrollRef: {current:null}, contentRef: {current:null}, actions, onReturnToLatest: noop };
  assert.equal(conversationMenuItems(base).some(item=>item.id === "withdraw-assistant-round"), false);
  let called = 0;
  let followed = 0;
  const assistantItems = conversationMenuItems({ ...base, withdrawRound: { disabled: false, onSelect: () => called++ } });
  assert.deepEqual(ids(assistantItems), ["withdraw-assistant-round", "copy-conversation"]);
  assert.equal(assistantItems[0].disabled, false);
  assistantItems[0].onSelect();
  assert.equal(called, 1);
  assert.equal(conversationMenuItems({ ...base, withdrawRound: { disabled: true, onSelect: noop } })[0].disabled, true);

  const workItems = conversationMenuItems({
    ...base,
    withdrawRound: { disabled: false, onSelect: noop },
    followUpWork: { label: "补充", onSelect: () => followed++ },
  });
  assert.deepEqual(ids(workItems), ["withdraw-assistant-round", "copy-conversation", "follow-up-work"]);
  workItems[2].onSelect();
  assert.equal(followed, 1);
});


test("personal assistant conversation actions all have icons", () => {
  const items=conversationMenuItems({t,conversation:"Hello",scrollRef:{current:null},contentRef:{current:null},actions,onReturnToLatest:noop,viewExecution:noop,withdrawRound:{disabled:false,onSelect:noop}});
  for(const item of items) assert.ok(item.icon, item.id+" must have an icon");
});

test("assistant bubble copy is distinct from conversation copy and absent on the background", () => {
  const copied = [];
  const messageText = "  [Target](asterdesk://session/target)\nOnly this bubble  ";
  const base = {
    t, conversation: "You:\nPrompt\n\nAssistant:\nAll replies",
    scrollRef: { current: null }, contentRef: { current: null },
    actions: { ...actions, copyText: text => copied.push(text) }, onReturnToLatest: noop,
    withdrawRound: { disabled: false, onSelect: noop },
  };
  const items = conversationMenuItems({ ...base, messageText });
  assert.deepEqual(ids(items), ["copy", "withdraw-assistant-round", "copy-conversation"]);
  assert.equal(items[0].label, "chat.copy");
  assert.ok(items[0].icon);
  items[0].onSelect();
  items.find(item => item.id === "copy-conversation").onSelect();
  assert.deepEqual(copied, [messageText, base.conversation]);
  assert.equal(conversationMenuItems(base).some(item => item.id === "copy"), false);
  assert.equal(conversationMenuItems({ ...base, messageText: "" }).some(item => item.id === "copy"), false);
  assert.equal(conversationMenuItems({ ...base, messageText, withdrawRound: undefined })
    .some(item => item.id === "copy"), false);
});
