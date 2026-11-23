import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const stylesheet = await read("../../../packages/chat-ui/src/messages.css");

// The disclosure header is a SIBLING of the collapse track, not a child of the
// body's flex column. The body's `gap: 6px` therefore never spanned the
// header-to-first-row distance: it measured 0px while every row below measured
// 6px, so the first tool of a batch collided with the summary line above it.
// The open group re-adds exactly that one rhythm inside the clipped track.
const ruleBody = (selectorPattern) => {
  const match = stylesheet.match(selectorPattern);
  assert.ok(match, `expected a rule matching ${selectorPattern}`);
  return match[1];
};

test("an open group gives its first tool row the same 6px as its siblings", () => {
  const open = ruleBody(
    /\.turn-process-step > \.tool-activity-group:not\(\.has-subagents\)\.open > \.tool-activity-collapse > \.tool-activity-collapse-inner \{([^}]*)\}/,
  );
  assert.match(open, /padding-top:\s*6px/);
});

test("the row-gap inside the body and the header offset agree", () => {
  // Both distances must stay the same token value, otherwise the first row and
  // its siblings drift apart again.
  const body = ruleBody(
    /\.turn-process-step > \.tool-activity-group:not\(\.has-subagents\) \.tool-activity-body \{([^}]*)\}/,
  );
  const gap = body.match(/gap:\s*(\d+)px/);
  assert.ok(gap, "the body must own a fixed row gap");
  const open = ruleBody(
    /\.turn-process-step > \.tool-activity-group:not\(\.has-subagents\)\.open > \.tool-activity-collapse > \.tool-activity-collapse-inner \{([^}]*)\}/,
  );
  const pad = open.match(/padding-top:\s*(\d+)px/);
  assert.ok(pad, "the open track must own a top offset");
  assert.equal(pad[1], gap[1]);
});

test("the offset only applies while open, so a shut group stays 0fr", () => {
  // The selector must be gated on `.open`. Without it the padding would leak
  // into the collapsed box and reopen the gap the disclosure just closed.
  const baseRules = stylesheet.match(
    /(?:^|\n)\.tool-activity-collapse-inner \{[^}]*\}/g,
  ) ?? [];
  for (const rule of baseRules) {
    assert.doesNotMatch(
      rule,
      /padding-top:\s*[1-9]/,
      "the base collapse-inner must not carry a top offset",
    );
  }
  assert.match(
    stylesheet,
    /\.tool-activity-group:not\(\.has-subagents\)\.open > \.tool-activity-collapse/,
    "the offset has to be scoped to the open state",
  );
});

test("subagent groups are excluded from the prose rhythm", () => {
  // `.has-subagents` is a tiled canvas with its own metrics; a shared offset
  // would push its first node away from the header padding.
  const everyOpenOffset = stylesheet.match(
    /\.turn-process-step > \.tool-activity-group[^{]*\.open > \.tool-activity-collapse[^{]*\{[^}]*padding-top[^}]*\}/g,
  ) ?? [];
  assert.ok(everyOpenOffset.length > 0, "expected at least the prose offset");
  for (const rule of everyOpenOffset) {
    assert.match(
      rule,
      /:not\(\.has-subagents\)/,
      `subagent groups must be excluded: ${rule}`,
    );
  }
});
