import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
const require = createRequire(import.meta.url);
const { parse } = createRequire(require.resolve("vite"))("postcss");
const rules = [];
for (const path of ["../../../packages/chat-ui/src/messages.css", "../src/styles/messages.css", "../src/styles/chat-shell.css"]) {
  parse(readFileSync(new URL(path, import.meta.url), "utf8")).walkRules(rule => rules.push(rule));
}
const value = (selector, prop) => rules.filter(rule => rule.selectors.includes(selector)).flatMap(rule => rule.nodes.filter(n => n.type === "decl" && n.prop === prop).map(n => n.value)).at(-1);
test("collaboration and user bubbles share geometry and text rhythm", () => {
  for (const prop of ["width", "max-width"]) assert.equal(value(".message-row.user .message-col", prop), value(".message-row.session-message .message-col", prop));
  for (const prop of ["width", "max-width", "padding", "border-radius", "font-size", "line-height"]) {
    const a = value(".message-row.user .message-bubble", prop);
    assert.ok(a, prop);
    assert.equal(value(".message-row.session-message .message-bubble", prop), a, prop);
  }
});
test("collaboration shares the user palette and keeps its own source identity", () => {
  assert.equal(value(".message-row.user .message-bubble", "background"), "var(--appearance-user-bg, var(--ds-user-message-bg))");
  // A cross-session turn answers a user message, so it reads the user palette
  // rather than a second one that could drift from it. Its source identity is
  // carried by the row, not by its colour.
  assert.equal(value(".message-row.session-message .message-bubble", "background"), "var(--appearance-user-bg, var(--ds-bg-sidebar))");
  const row = readFileSync(new URL("../src/features/chat/transcript/MessageRow.tsx", import.meta.url), "utf8");
  assert.match(row, /isSessionMessage/);
  assert.match(row, /sessionCollaboration.agentMessage/);
});
