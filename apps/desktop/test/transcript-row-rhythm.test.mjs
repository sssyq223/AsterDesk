import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const messages = readFileSync(
  new URL("../../../packages/chat-ui/src/messages.css", import.meta.url),
  "utf8",
);

/**
 * Declarations of the last rule whose selector list contains `selector`.
 *
 * Comments are skipped rather than stripped: this file documents its rules with
 * braces in the prose, which would otherwise unbalance the block scan. Later
 * rules win in CSS, so the last match is the one that applies.
 */
function ruleFor(selector) {
  const wanted = new Set(selector.split(",").map((part) => part.trim()));
  let found = "";
  let index = 0;
  while (index < messages.length) {
    const open = messages.indexOf("{", index);
    if (open < 0) break;
    let head = messages.slice(index, open);
    // Drop a comment that runs into the selector list.
    const commentAt = head.lastIndexOf("*/");
    if (commentAt >= 0) head = head.slice(commentAt + 2);
    const close = messages.indexOf("}", open);
    if (close < 0) break;
    const selectors = head
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (selectors.some((part) => wanted.has(part))) {
      found = messages.slice(open + 1, close);
    }
    index = close + 1;
  }
  return found;
}

function value(selector, property) {
  return ruleFor(selector)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1]
    ?.trim();
}

/*
 * The reported turn read as three uneven gaps: "已思考" → prose looked wider
 * than prose → "已搜索文件". `.turn-process` is a flex column, so a child's
 * block margin never collapses with its 8px gap. The thought line renders as a
 * bare `.tool-row` (global `margin-block: 6px`) while the tool group and prose
 * fragment have theirs zeroed, giving 14px above the prose and 8px below it.
 * Row rhythm has to come from the gap alone.
 */
test("the turn process column owns the row rhythm", () => {
  assert.equal(value(".turn-process", "gap"), "var(--chat-transcript-row-gap, 8px)");
  assert.equal(value(".turn-process", "margin"), "0");
});

test("every direct step child contributes no extra block margin", () => {
  for (const selector of [
    ".turn-process-step > .tool-row",
    ".turn-process-step > .tool-activity-group",
    ".turn-process-step > .transcript-compaction-row",
    ".turn-process-step > .assistant-turn-fragment",
  ]) {
    const margin = value(selector, "margin-block") ?? value(selector, "margin");
    assert.equal(margin, "0", `${selector} must not add margin`);
  }
});

test("the bare thought row is scoped back to the shared gap", () => {
  // The unscoped row rule is what leaked through; it stays as-is for grouped
  // rows and is cancelled only where the step column owns the spacing.
  assert.match(messages, /\.tool-row \{ margin-block: 6px; \}/);
  assert.match(messages, /\.turn-process-step > \.tool-row \{ margin-block: 0; \}/);
});

test("the thinking row is a direct step child, not a grouped one", () => {
  const shared = readFileSync(
    new URL("../src/features/chat/transcript/shared.tsx", import.meta.url),
    "utf8",
  );
  const sharedView = readFileSync(
    new URL("../../../packages/chat-ui/src/thinking-row.tsx", import.meta.url),
    "utf8",
  );
  // ThinkingRow delegates to ThinkingRowView, which renders the bare `.tool-row` that the scoped rule targets.
  assert.match(shared, /<ThinkingRowView\b/);
  assert.match(sharedView, /className=\{`tool-row thinking \$\{open \? "open" : ""\}`\}/);
});
