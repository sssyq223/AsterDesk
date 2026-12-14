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
let pendingUpdates;
const hookValues = [];
const fakeReact = {
  useState(initial) {
    const index = hookIndex++;
    if (!(index in hookValues)) hookValues[index] = initial;
    return [hookValues[index], value => {
      const apply = () => { hookValues[index] = typeof value === "function" ? value(hookValues[index]) : value; };
      if (pendingUpdates) pendingUpdates.push(apply);
      else apply();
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
  if (spec === "./TeamAvatar") return { TeamAvatar: () => null };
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

test("project and standalone team rows expose a group icon", () => {
  const sidebar = readFileSync(join(root, "src/components/Sidebar.tsx"), "utf8");
  assert.match(sidebar, /session\.kind === "team"\s*\?\s*\(\s*<IconUsers/);
});

test("the workspace roster never renders a second discussion or composer", () => {
  const tree = render(baseProps);
  assert.ok(find(tree, "team-conversation-roster"));
  assert.equal(Boolean(find(tree, "team-conversation-input")), false);
  assert.doesNotMatch(textContent(tree), /Review three projects/);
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

test("deferred edits survive React releasing the change event", () => {
  resetHooks();
  find(render(baseProps), "team-conversation-edit-member-research-1").props.onClick();
  const editor = render(baseProps);
  const fields = ["name", "role", "instructions"];
  const updates = [];
  pendingUpdates = updates;
  for (const field of fields) {
    const event = { currentTarget: { value: field } };
    find(editor, "team-conversation-member-" + field + "-input").props.onChange(event);
    event.currentTarget = null;
  }
  pendingUpdates = undefined;
  updates.forEach(apply => apply());
  const result = render(baseProps);
  for (const field of fields) {
    assert.equal(find(result, "team-conversation-member-" + field + "-input").props.value, field);
  }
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
  assert.ok(find(loading, "team-conversation-roster-loading"));
  assert.ok(find(render({ ...baseProps, members: [] }), "team-conversation-no-members"));
});

test("first send, persisted replay, repeated prompt and shared replies use one transcript", () => {
  const question = { id: "q1", role: "user", content: "Compare", createdAt: "2026-12-14T01:00:00Z" };
  const hidden = { ...question, id: "receipt", sessionMessage: {}, content: "private" };
  const messages = [question, hidden, { ...question, role: "tool", id: "tool" }];
  assert.deepEqual(actionsExports.projectTeamDiscussion(messages, null), [question]);
  const team = { members: baseProps.members, entries: [
    { id: "u", speakerKind: "user", text: "Compare", createdAt: question.createdAt },
    { id: "invite", invitation: true, speakerKind: "leader", text: "Invited", createdAt: question.createdAt },
    { id: "r", speakerKind: "member", speakerMemberId: "research-1", text: "**Research**", createdAt: "2026-12-14T01:00:01Z" },
    { id: "s", speakerKind: "leader", kind: "summary", text: "Done", createdAt: "2026-12-14T01:00:02Z" },
  ] };
  const rows = actionsExports.projectTeamDiscussion([...messages, { ...question, id: "q2", createdAt: "2026-12-14T01:00:03Z" }], team);
  assert.deepEqual(rows.map(row => row.content), ["Compare", "**Research**", "Done", "Compare"]);
  assert.equal(rows[1].discussion.name, "Morgan");
  assert.equal(rows[2].discussion.summary, true);
});

test("team speaker identities distinguish peers and link replies to the correct trace", () => {
  const members = [
    { id: "lead", sessionId: "team", name: "Leader", createdAt: "01" },
    { id: "one", sessionId: "a", name: "Product Owner", createdAt: "02" },
    { id: "two", sessionId: "b", name: "Design", createdAt: "03" },
  ];
  const team = { id: "team", members, entries: members.map((member, i) => ({
    id: member.id, speakerMemberId: member.id, speakerKind: i ? "member" : "leader",
    text: "Reply", createdAt: "2026-12-14T01:00:00Z",
  })) };
  const [lead, one, two] = actionsExports.projectTeamDiscussion([], team).map(row => row.discussion);
  assert.equal(lead.tone, "leader");
  assert.notEqual(one.tone, two.tone);
  assert.equal(one.trace.memberSessionId, "a");
  assert.equal(one.trace.memberId, "one");
  assert.equal(actionsExports.teamInitials(one.name), "PO");
  assert.equal(actionsExports.teamInitials("安全负责人"), "安全");
  members.reverse();
  members[0].name = "Visual Design";
  members[0].sessionId = null;
  const renamed = actionsExports.projectTeamDiscussion([], team)[2].discussion;
  assert.equal(renamed.tone, two.tone);
  assert.equal(renamed.trace, undefined);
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
  assert.ok(workPanelSource.includes('t("teamConversation.members")'));
  assert.ok(sessionSource.includes("openTeamMemberTrace(trace)"));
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

test("addressed questions and replies keep distinct links across repeated text and roster edits", () => {
  const team = { id: "t", members: [{ id: "m", name: "Ada", sessionId: "a" }], entries: [
    { id: "q", speakerKind: "user", text: "Verify", deliveries: [{ memberId: "m", status: "completed" }] },
    { id: "r", speakerKind: "member", speakerMemberId: "m", text: "Verified", replyToEntryId: "q" },
  ] };
  const rows = actionsExports.projectTeamDiscussion([], team);
  assert.equal(rows[0].discussion.recipients[0].trace.memberSessionId, "a");
  assert.equal(rows[0].discussion.recipients[0].status, "completed");
  assert.equal(rows[1].discussion.replyTo.user, true);
  assert.equal(rows[1].discussion.replyTo.text, "Verify");
});

test("a member inviting a teammate never adds a recipient to the user's question", () => {
  const team = { id: "t", members: [{ id: "m", name: "Ada", sessionId: "a" }], entries: [
    { id: "q", speakerKind: "user", text: "Verify" },
    { id: "i", speakerKind: "member", invitation: true, deliveries: [{ memberId: "m", status: "running" }] },
  ] };
  const rows = actionsExports.projectTeamDiscussion([], team);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].discussion.recipients?.length ?? 0, 0);
});
