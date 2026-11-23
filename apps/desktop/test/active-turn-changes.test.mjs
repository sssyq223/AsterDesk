import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { summarizeSessionFileChanges } from "../src/lib/workspace-review.ts";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const message = (id, overrides = {}) => ({
  id,
  role: "tool",
  content: "",
  createdAt: "2026-01-01T00:00:00Z",
  toolName: "Edit",
  toolStatus: "success",
  toolResult: {
    details: {
      root: "workspace",
      review: {
        version: 1,
        snapshotId: id,
        messageId: id,
        path: `${id}.ts`,
        operation: "edit",
        status: "modified",
        state: "active",
        additions: overrides.additions ?? 4,
        deletions: overrides.deletions ?? 2,
        hunks: [],
        reversible: true,
      },
    },
  },
});

test("completed turn changes are scoped to one assistant turn", async () => {
  const source = await read("src/features/chat/transcript/CompletedTurnChangesSummary.tsx");
  assert.match(source, /summarizeSessionFileChanges\(messages, workspacePath\)/);
  assert.match(source, /if \(!summary \|\| summary\.fileCount === 0\) return null/);
  const messages = [
    message("one", { additions: 7, deletions: 3 }),
    message("two", { additions: 2, deletions: 1 }),
  ];
  const summary = summarizeSessionFileChanges(messages);
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.additions, 9);
  assert.equal(summary.deletions, 4);
});

test("completed summary is not rendered after the conclusion", async () => {
  const assistant = await read("src/features/chat/transcript/AssistantTurn.tsx");
  assert.doesNotMatch(assistant, /<CompletedTurnChangesSummary/);
  const transcript = await read("src/features/chat/transcript/ChatTranscript.tsx");
  assert.doesNotMatch(transcript, /ActiveTurnChangesSummary|transcript-turn-changes/);
});

test("completed changes use the compact centered pill", async () => {
  const source = await read("src/features/chat/transcript/CompletedTurnChangesSummary.tsx");
  assert.match(source, /className=\"transcript-completed-changes is-compact\"/);
  const css = await read("../../packages/chat-ui/src/messages.css");
  assert.match(css, /\.transcript-completed-changes\.is-compact[\s\S]*?background: var\(--ds-tile\);/);
  assert.match(css, /\.transcript-completed-changes\.is-compact \.transcript-completed-changes-files[\s\S]*?display: none;/);
});

test("completed change totals share the label typography and baseline", async () => {
  const css = await read("../../packages/chat-ui/src/messages.css");
  assert.match(css, /\.transcript-completed-changes\.is-compact \.transcript-completed-changes-heading\s*\{[^}]*align-items: baseline;/);
  assert.match(css, /\.transcript-completed-changes\.is-compact \.transcript-completed-changes-totals\s*\{[^}]*align-items: baseline;[^}]*font: inherit;/);
  assert.match(css, /\.transcript-completed-changes\.is-compact \.transcript-completed-changes-totals > \.diff-counts,\s*\.transcript-completed-changes\.is-compact \.transcript-completed-changes-totals > \.diff-counts > span[\s\S]*?font: inherit;/);
});

test("the completed changes card is a top-level rule, not nested in another", async () => {
  const css = await read("../../packages/chat-ui/src/messages.css");
  const at = css.indexOf(".transcript-completed-changes {");
  assert.ok(at > 0, "the card has a root rule");
  const before = css.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, "").trimEnd();
  // An upstream rule that lost its body once swallowed this whole block, making
  // every rule `.message-error .transcript-completed-changes-*` and leaving the
  // card unstyled — while the braces still balanced, so nothing else noticed.
  assert.ok(
    before.endsWith("}"),
    "the card must start where the previous rule closed, not inside another rule",
  );
});

test("completed change rows share one pinned grid, like the composer card", async () => {
  const css = await read("../../packages/chat-ui/src/messages.css");
  const cardStart = css.indexOf(".transcript-completed-changes {");
  // Anchor on the line start: `.message-error {` is also the tail of the
  // earlier `.run-activity-error-popover.message-error {` selector.
  const cardEnd = css.indexOf("\n.message-error {");
  assert.ok(cardStart > 0 && cardEnd > cardStart, "the card block sits above .message-error");
  const card = css.slice(cardStart, cardEnd);

  const listStart = card.indexOf(".transcript-completed-changes-files {");
  assert.ok(listStart >= 0, "the file list has its own rule");
  const list = card.slice(listStart, card.indexOf("}", listStart));
  assert.match(list, /display: grid;/);
  assert.match(
    list,
    /grid-template-columns:\s*minmax\(0, 1fr\) max-content max-content max-content;/,
  );
  assert.match(
    card,
    /\.transcript-completed-changes-path \{[\s\S]*?color: var\(--ds-accent\);[\s\S]*?text-decoration: none;/,
  );

  // The rows dissolve into the list's grid and the counts dissolve into the
  // row's, so all four columns come from one flow and can each be pinned.
  assert.match(card, /\.transcript-completed-changes-file \{\s*display: contents;/);
  assert.match(card, /\.transcript-completed-changes-file > \.diff-counts \{\s*display: contents;/);

  const pinned = [
    [".transcript-completed-changes-path", 1],
    [".transcript-completed-changes-scope", 2],
    [".transcript-completed-changes-file > .diff-counts > .diff-count-add", 3],
    [".transcript-completed-changes-file > .diff-counts > .diff-count-del", 4],
  ];
  for (const [selector, column] of pinned) {
    const at = card.indexOf(`${selector} {`);
    assert.ok(at >= 0, `${selector} has a rule of its own`);
    const rule = card.slice(at, card.indexOf("}", at));
    assert.match(
      rule,
      new RegExp(`grid-column: ${column};`),
      `${selector} must be pinned to column ${column}`,
    );
    // Pinning puts the cell in its track; it does not decide where the digits
    // sit inside it. Left-aligned, every row's numbers start on one x and end
    // wherever their width lands, so `+1` and `+120` look ragged against the
    // card's right side. Right-aligning makes them end on one x instead.
    if (selector.endsWith(".diff-count-add") || selector.endsWith(".diff-count-del")) {
      assert.match(rule, /text-align: right;/, `${selector} must right-align its digits`);
    }
  }

  // Pushing the scope cell's own content to the end moved the first label of a
  // two-label row left of the one-label rows, so 工作区外 stopped lining up.
  const scopeAt = card.indexOf(".transcript-completed-changes-scope {");
  const scopeRule = card.slice(scopeAt, card.indexOf("}", scopeAt));
  assert.doesNotMatch(scopeRule, /justify-self/);
});

test("a completed change row keeps known counts and marks incomplete evidence", async () => {
  const source = await read("src/features/chat/transcript/CompletedTurnChangesSummary.tsx");
  // Both scope labels share one cell, so the cell always starts at the track
  // edge whether the row has one label or two.
  assert.match(source, /<span className="transcript-completed-changes-scope">/);
  assert.match(source, /file\.root === "external"/);
  assert.match(source, /file\.binary/);
  // One tool may lose exact line counts during reconnect recovery. Keep the
  // other tools' durable counts visible and label the aggregate as partial.
  assert.doesNotMatch(source, /file\.countsIncomplete/);
  assert.match(source, /summary\.countsIncomplete/);
  assert.match(source, /chat\.composerChanges\.incomplete/);
  assert.doesNotMatch(source, /summary\.hasTextChanges\s*&&\s*!summary\.countsIncomplete/);
});
