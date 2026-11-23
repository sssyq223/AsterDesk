import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [desktopMessages, chatUIMessages, chatShellStyles] = await Promise.all([
  read("../src/styles/messages.css"),
  read("../../../packages/chat-ui/src/messages.css"),
  read("../src/styles/chat-shell.css"),
]);

// The runtime phase row is a fixed one-line band: `.transcript-runtime-phase >
// :is(.run-activity-indicator, .planning-state-indicator)` sets
// `height: var(--chat-transcript-line-height)` with `overflow: hidden`.
// A waiting-subagents label names every active agent and its action, so it is
// far wider than the row. Wrapping painted a clipped second line, which read as
// a torn, half-visible line of text.
test("runtime activity label stays on one line and ellipsizes", () => {
  const rule = chatUIMessages.match(
    /\.run-activity-indicator \.working-indicator-label\s*\{([^}]*)\}/,
  )?.[1];
  assert.ok(rule, "the activity label rule exists");
  assert.match(rule, /white-space:\s*nowrap/);
  assert.doesNotMatch(rule, /white-space:\s*normal/);
  assert.match(rule, /text-overflow:\s*ellipsis/);
  assert.match(rule, /overflow:\s*hidden/);
  // Without a shrinkable flex item the label would push the elapsed time out of
  // the row instead of ellipsizing.
  assert.match(rule, /min-width:\s*0/);
});

// The desktop stylesheet only re-exports the chat-ui one, so the rule above has
// to live in the package file to reach the renderer at all.
test("desktop stylesheet forwards to the chat-ui messages stylesheet", () => {
  assert.match(desktopMessages, /@import\s+"@asterdesk\/chat-ui\/messages\.css";/);
});

// Regression guard for the actual defect: two class+class selectors set
// `white-space` on the same element. Same specificity means the later import
// wins silently, so the desktop chat-shell rule that wanted `nowrap` was
// overridden by the package rule that wanted `normal`.
test("no later rule re-enables wrapping on the activity label", () => {
  assert.match(
    chatShellStyles,
    /\.transcript-runtime-phase \.working-indicator-label[\s\S]*?white-space:\s*nowrap/,
  );
  const wrapping = chatUIMessages.match(
    /\.run-activity-indicator \.working-indicator-label\s*\{[^}]*white-space:\s*normal/,
  );
  assert.equal(wrapping, null, "the package rule must not restore wrapping");
});
