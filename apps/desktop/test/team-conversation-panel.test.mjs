import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = readFileSync(join(root, "src/components/TeamConversationPanel.tsx"), "utf8");
const sessionSource = readFileSync(join(root, "src/components/TeamConversationSession.tsx"), "utf8");
const workPanelSource = readFileSync(join(root, "src/components/workpanel/WorkPanel.tsx"), "utf8");
const actionsSource = readFileSync(join(root, "src/components/team-conversation-actions.ts"), "utf8");
const actionsCompiled = ts.transpileModule(actionsSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const actionsExports = {};
new Function("exports", actionsCompiled)(actionsExports);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;

const words = {
  "teamConversation.members": "Members",
  "teamConversation.edit": "Edit",
  "teamConversation.editMember": "Edit {{name}}'s team instructions",
  "teamConversation.memberSettings": "Team member settings",
  "teamConversation.memberName": "Name",
  "teamConversation.memberRole": "Role",
  "teamConversation.memberInstructions": "Team instructions",
  "teamConversation.memberInstructionsHint": "Only apply in this team discussion.",
  "teamConversation.memberSaveFailed": "Could not save team member settings.",
  "teamConversation.save": "Save",
  "teamConversation.saving": "Saving…",
  "teamConversation.cancel": "Cancel",
  "teamConversation.summaryComplete": "Summary ready",
  "teamConversation.leader": "Leader",
  "teamConversation.you": "You",
  "teamConversation.unknownMember": "Team member",
  "teamConversation.showMemberTrace": "Show {{name}}'s activity",
  "teamConversation.discussion": "Discussion",
  "teamConversation.summary": "Leader summary",
  "teamConversation.summarySource": "Summary prepared by {{name}}",
  "teamConversation.loading": "Loading team conversation…",
  "teamConversation.noMembers": "No discussion members yet",
  "teamConversation.emptyTitle": "Describe what you want to discuss",
  "teamConversation.emptyDescription": "The Leader will bring in relevant members.",
  "teamConversation.inputLabel": "Message to the team",
  "teamConversation.inputPlaceholder": "Share context or ask the team…",
  "teamConversation.discussionHint": "Discuss and analyze together",
  "teamConversation.send": "Send",
  "teamConversation.sending": "Sending…",
  "teamConversation.sendFailed": "Message could not be sent. Your draft is still here.",
};

const elements = [];
function element(type, props, key) {
  const value = { type, props: { ...props, key } };
  elements.push(value);
  return value;
}

let hookIndex = 0;
const hookValues = [];
const fakeReact = {
  useState(initial) {
    const index = hookIndex++;
    if (!(index in hookValues)) hookValues[index] = initial;
    return [hookValues[index], value => {
      hookValues[index] = typeof value === "function" ? value(hookValues[index]) : value;
    }];
  },
};
const jsxRuntime = { jsx: element, jsxs: element, Fragment: Symbol.for("fragment") };
const icons = { IconPlus: () => null, IconSend: () => null, IconSubagents: () => null };
const translations = {
  t(key, values = {}) {
    return (words[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name] ?? ""));
  },
  i18n: { language: "en", resolvedLanguage: "en" },
};
const exports = {};
new Function("exports", "require", compiled)(exports, spec => {
  if (spec === "react") return fakeReact;
  if (spec === "react/jsx-runtime") return jsxRuntime;
  if (spec === "react-i18next") return { useTranslation: () => translations };
  if (spec === "./icons") return icons;
  if (spec.endsWith(".css")) return {};
  throw new Error(`Unexpected import ${spec}`);
});

function render(props) {
  hookIndex = 0;
  elements.length = 0;
  return exports.TeamConversationPanel(props);
}

function resetHooks() {
  hookIndex = 0;
  hookValues.length = 0;
}

function walk(node, visit) {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  walk(node.props?.children, visit);
}

function find(rootNode, testId) {
  let result;
  walk(rootNode, node => {
    if (node.props?.["data-testid"] === testId) result = node;
  });
  return result;
}

function textContent(node) {
  if (node == null || typeof node === "boolean") return "";
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node !== "object") return String(node);
  return textContent(node.props?.children);
}

const baseProps = {
  title: "Project review",
  members: [
    { id: "lead-1", kind: "leader", name: "Avery", role: "Coordinator" },
    { id: "research-1", kind: "member", name: "Morgan", role: "Research", parentId: "lead-1" },
  ],
  entries: [
    { id: "message-1", kind: "message", speaker: { kind: "user" }, text: "Review three projects", createdAt: "2026-12-13T02:00:00.000Z" },
    { id: "message-2", kind: "message", speaker: { kind: "member", memberId: "research-1" }, text: "I found two overlapping skills.", createdAt: "2026-12-13T02:01:00.000Z" },
    { id: "summary-1", kind: "summary", speaker: { kind: "leader", memberId: "lead-1" }, text: "The projects share a common architecture.", createdAt: "2026-12-13T02:02:00.000Z" },
  ],
  onSendMessage() {},
  onSelectMemberForTrace() {},
  onUpdateMember() {},
};

test("discussion view labels participants and shows the Leader as the source of a summary", () => {
  const tree = render(baseProps);
  assert.equal(find(tree, "team-conversation-panel").props["data-testid"], "team-conversation-panel");
  assert.match(textContent(find(tree, "team-conversation-entry-message-1")) + textContent(tree), /You/);
  assert.match(textContent(find(tree, "team-conversation-entry-message-2")), /Morgan/);
  const summary = find(tree, "team-conversation-summary-summary-1");
  assert.match(textContent(summary), /Leader summary/);
  assert.match(textContent(summary), /Summary prepared by Avery/);
  assert.match(textContent(summary), /common architecture/);
  assert.doesNotMatch(textContent(tree), /start implementation|assign tasks/i);
});

test("selecting a member requests that member's right-side trace", () => {
  let selected;
  const tree = render({ ...baseProps, onSelectMemberForTrace: id => { selected = id; } });
  find(tree, "team-conversation-member-research-1").props.onClick();
  assert.equal(selected, "research-1");
});

test("editing a member saves only the team-scoped name, role, and instructions", async () => {
  resetHooks();
  let update;
  const props = { ...baseProps, onUpdateMember: (id, value) => { update = { id, value }; } };
  find(render(props), "team-conversation-edit-member-research-1").props.onClick();
  const editor = find(render(props), "team-conversation-member-editor");
  find(editor, "team-conversation-member-name-input").props.onChange({ currentTarget: { value: "Morgan Lee" } });
  find(editor, "team-conversation-member-role-input").props.onChange({ currentTarget: { value: "Product research" } });
  find(editor, "team-conversation-member-instructions-input").props.onChange({ currentTarget: { value: "Compare user impact." } });
  const readyEditor = find(render(props), "team-conversation-member-editor");
  readyEditor.props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(update, {
    id: "research-1",
    value: { name: "Morgan Lee", role: "Product research", instructions: "Compare user impact." },
  });
  assert.equal(find(render(props), "team-conversation-member-editor"), undefined);
});

test("a failed member save stays open and can be retried", async () => {
  resetHooks();
  let attempts = 0;
  const props = { ...baseProps, onUpdateMember: async () => { attempts += 1; throw new Error("offline"); } };
  find(render(props), "team-conversation-edit-member-research-1").props.onClick();
  let editor = find(render(props), "team-conversation-member-editor");
  editor.props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  editor = find(render(props), "team-conversation-member-editor");
  assert.ok(editor);
  assert.ok(find(editor, "team-conversation-member-save-error"));
  editor.props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
});

test("an empty role cannot be saved", () => {
  resetHooks();
  let attempts = 0;
  const props = { ...baseProps, onUpdateMember: () => { attempts += 1; } };
  find(render(props), "team-conversation-edit-member-research-1").props.onClick();
  const editor = find(render(props), "team-conversation-member-editor");
  find(editor, "team-conversation-member-role-input").props.onChange({ currentTarget: { value: "   " } });
  const emptyRoleEditor = find(render(props), "team-conversation-member-editor");
  assert.equal(find(emptyRoleEditor, "team-conversation-member-save").props.disabled, true);
  emptyRoleEditor.props.onSubmit({ preventDefault() {} });
  assert.equal(attempts, 0);
});

test("loading and empty states have stable accessible markers", () => {
  const loading = render({ ...baseProps, entries: [], members: [], loading: true });
  assert.ok(find(loading, "team-conversation-loading"));
  assert.ok(find(loading, "team-conversation-roster-loading"));
  const empty = render({ ...baseProps, entries: [], members: [] });
  assert.match(textContent(find(empty, "team-conversation-empty")), /Describe what you want to discuss/);
  assert.ok(find(empty, "team-conversation-no-members"));
});

test("sending preserves a draft and exposes an error when delivery fails", async () => {
  resetHooks();
  let rejectSend;
  let sent;
  const tree = render({
    ...baseProps,
    onSendMessage: text => { sent = text; return new Promise((_, reject) => { rejectSend = reject; }); },
  });
  const input = find(tree, "team-conversation-input");
  input.props.onChange({ currentTarget: { value: "Please compare the projects" } });
  const readyTree = render({
    ...baseProps,
    onSendMessage: text => { sent = text; return new Promise((_, reject) => { rejectSend = reject; }); },
  });
  const form = find(readyTree, "team-conversation-composer");
  form.props.onSubmit({ preventDefault() {} });
  assert.equal(sent, "Please compare the projects");
  assert.equal(find(readyTree, "team-conversation-send").props.disabled, false);
  rejectSend(new Error("offline"));
  await Promise.resolve();
  await Promise.resolve();
  const failedTree = render(baseProps);
  assert.match(textContent(find(failedTree, "team-conversation-send-error")), /draft is still here/);
  assert.equal(find(failedTree, "team-conversation-input").props.value, "Please compare the projects");
});

test("the shared record is durable before Leader dispatch and retry reuses its idempotency key", async () => {
  const pending = { text: "Compare these projects", idempotencyKey: "stable-key", accepted: false };
  const calls = [];
  const append = async input => { calls.push(["append", input.idempotencyKey]); };
  const reload = async () => { calls.push(["reload"]); };
  let prompts = 0;
  const prompt = async () => {
    calls.push(["prompt"]);
    prompts += 1;
    if (prompts === 1) throw new Error("temporarily unavailable");
    return true;
  };
  await assert.rejects(actionsExports.dispatchTeamMessage("team-1", pending, append, reload, prompt));
  await actionsExports.dispatchTeamMessage("team-1", pending, append, reload, prompt);
  assert.deepEqual(calls, [
    ["append", "stable-key"], ["reload"], ["prompt"],
    ["append", "stable-key"], ["reload"], ["prompt"],
  ]);
  assert.equal(pending.accepted, true);
  assert.ok(sessionSource.includes("pending = { text, idempotencyKey: crypto.randomUUID(), accepted: false }"));
  assert.ok(sessionSource.includes("dispatchTeamMessage("));
  assert.ok(sessionSource.includes("loadLatestTeam("));
});

test("a late team load cannot overwrite a newer result", async () => {
  const gate = actionsExports.createLatestRequestGate();
  let resolveFirst;
  let resolveSecond;
  const committed = [];
  const first = actionsExports.loadLatestTeam(
    gate,
    () => new Promise(resolve => { resolveFirst = resolve; }),
    value => committed.push(value),
    () => committed.push("first failed"),
  );
  const second = actionsExports.loadLatestTeam(
    gate,
    () => new Promise(resolve => { resolveSecond = resolve; }),
    value => committed.push(value),
    () => committed.push("second failed"),
  );
  resolveSecond("new result");
  await second;
  resolveFirst("stale result");
  await first;
  assert.deepEqual(committed, ["new result"]);
});

test("member trace can return to the shared work panel Task view", () => {
  assert.ok(workPanelSource.includes('data-testid="work-panel-team-task-return"'));
  assert.ok(workPanelSource.includes("onClick={closeTeamMemberTrace}"));
  assert.ok(workPanelSource.includes('t("panel.subagentTask")'));
  assert.ok(sessionSource.includes("setSelectedMemberId(memberId)"));
  assert.ok(sessionSource.includes("openTeamMemberTrace({"));
});

test("member tree follows parentId and preserves orphaned members", () => {
  resetHooks();
  const tree = exports.buildTeamMemberTree([
    { id: "child", kind: "member", name: "Child", parentId: "parent" },
    { id: "parent", kind: "leader", name: "Parent" },
    { id: "orphan", kind: "member", name: "Orphan", parentId: "missing" },
  ]);
  assert.equal(tree.length, 2);
  assert.equal(tree[0].id, "parent");
  assert.equal(tree[0].children[0].id, "child");
  assert.equal(tree[1].id, "orphan");
});
