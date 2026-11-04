import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { parse } = createRequire(require.resolve("vite"))("postcss");
const css = parse(readFileSync(new URL("../../../packages/chat-ui/src/messages.css", import.meta.url), "utf8"));
const rules = [];
css.walkRules((rule) => rules.push(rule));
const withSelector = (selector) => rules.filter((rule) => rule.selectors.includes(selector));
const value = (selector, property) => withSelector(selector).flatMap((rule) =>
  rule.nodes.filter((node) => node.type === "decl" && node.prop === property).map((node) => node.value),
).at(-1);

test("assistant column sizing and rhythm cannot leak into nested steering rows", () => {
  for (const role of ["assistant", "system", "tool"]) {
    assert.equal(withSelector(`.message-row.${role} .message-col`).length, 0);
    assert.equal(value(`.message-row.${role} > .message-col`, "align-items"), "flex-start");
  }
  assert.equal(value(".message-row.user .message-col", "align-items"), "flex-end");
  assert.equal(
    value(".message-row.assistant > .message-col", "gap"),
    "var(--chat-transcript-row-gap, 8px)",
  );
});

test("transparent assistant bubbles are scoped to their owner, not a nested user bubble", () => {
  for (const role of ["assistant", "system", "tool"]) {
    assert.equal(withSelector(`.message-row.${role} .message-bubble`).length, 0);
    assert.equal(value(`.message-row.${role} > .message-col > .message-bubble`, "background"), "transparent");
  }
  assert.equal(value(".assistant-turn-fragment", "padding"), "0");
  assert.equal(value(".assistant-turn-fragment", "background"), "transparent");
});

test("embedded user rows span the prose column so ordinary flex-end aligns the bubble right", () => {
  assert.equal(value(".message-row.user", "justify-content"), "flex-end");
  assert.equal(value(".message-row.user .message-line > .message-timestamp", "margin-left"), "0");
  for (const selector of [".assistant-turn > .message-col > .message-row", ".turn-process-body > .message-row"]) {
    assert.equal(value(selector, "width"), "100%");
    assert.equal(value(selector, "min-width"), "0");
  }
});

test("streaming prose and process prose share geometry and a single gap owner", () => {
  assert.equal(value(".turn-process-body", "padding"), "0");
  assert.equal(value(".turn-process-body", "display"), "flex");
  assert.equal(value(".turn-process-body", "gap"), "var(--chat-transcript-row-gap, 8px)");
  assert.equal(value(".turn-process", "margin"), "0");
  assert.equal(value(".turn-process", "gap"), "var(--chat-transcript-row-gap, 8px)");
  assert.equal(value(".turn-process-step > .assistant-turn-fragment", "margin-block"), "0");
  assert.equal(value(".turn-process-step > .tool-activity-group", "margin-block"), "0");
  const progress = ".turn-process-step > .assistant-turn-line > .assistant-turn-fragment";
  assert.equal(value(progress, "padding"), "0");
  assert.equal(value(progress, "margin"), "0");
  assert.equal(value(progress, "font-size"), undefined);
  assert.equal(value(progress, "line-height"), undefined);
  assert.equal(value(`${progress} > .prose-chat`, "font-size"), undefined);
  assert.equal(value(`${progress} > .prose-chat`, "line-height"), undefined);
  assert.equal(value(`${progress} > .prose-chat > p`, "margin"), undefined);
  assert.equal(value(".turn-process-step > .tool-activity-group:not(.has-subagents) .tool-activity-body", "padding"), "0");
  assert.equal(value(".turn-process-step > .tool-activity-group:not(.has-subagents) .tool-activity-body", "gap"), "6px");
});
