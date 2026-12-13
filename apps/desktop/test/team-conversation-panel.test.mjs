import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = readFileSync(join(root, "src/components/TeamConversationPanel.tsx"), "utf8");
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
  "teamConversation.inviteMember": "Invite member",
  "teamConversation.leader": "Leader",
  "teamConversation.you": "You",
  "teamConversation.unknownMember": "Team member",
  "teamConversation.showMemberTrace": "Show {{name}}'s activity",
  "teamConversation.discussion": "Discussion",
  "teamConversation.summary": "Leader summary",
  "teamConversation.summarySource": "Summary prepared by {{name}}",
  "teamConversation.loading": "Loading team conversation…",
  "teamConversation.noMembers": "No team members yet",
  "teamConversation.emptyTitle": "Discussion has not started",
  "teamConversation.emptyDescription": "Messages from the team will appear here.",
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
  onInviteMember() {},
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

test("inviting a member opens the picker without assigning work", () => {
  let inviteCount = 0;
  let sendCount = 0;
  const tree = render({
    ...baseProps,
    members: [],
    onInviteMember: () => { inviteCount += 1; },
    onSendMessage: () => { sendCount += 1; },
  });
  find(tree, "team-conversation-invite-member").props.onClick();
  assert.equal(inviteCount, 1);
  assert.equal(sendCount, 0);
  assert.ok(find(tree, "team-conversation-no-members"));
});

test("loading and empty states have stable accessible markers", () => {
  const loading = render({ ...baseProps, entries: [], members: [], loading: true });
  assert.ok(find(loading, "team-conversation-loading"));
  assert.ok(find(loading, "team-conversation-roster-loading"));
  const empty = render({ ...baseProps, entries: [], members: [] });
  assert.match(textContent(find(empty, "team-conversation-empty")), /Discussion has not started/);
  assert.ok(find(empty, "team-conversation-no-members"));
});

test("sending preserves a draft and exposes an error when delivery fails", async () => {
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

test("member tree follows parentId and preserves orphaned members", () => {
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
