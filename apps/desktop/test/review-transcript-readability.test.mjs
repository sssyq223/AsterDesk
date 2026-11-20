import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const css = await readFile(new URL("../../../packages/chat-ui/src/readability.css", import.meta.url), "utf8");
const start = css.indexOf("/* Recorded Write/Edit changes");
const end = css.indexOf(".thread-content :is(.tool-row-header", start);
const rules = css.slice(start, end);

test("review presentation overrides stay inside the transcript and exclude compact panel cards", () => {
  assert.ok(start >= 0 && end > start);
  const selectors = [...rules.matchAll(/(?:^|\n)([^{}]+)\{/g)].map((m) => m[1].replace(/\/\*[\s\S]*?\*\//g, "").trim());
  assert.equal(selectors.length, 7);
  for (const selector of selectors) {
    assert.ok(selector.startsWith(".thread-content .review-change-card:not(.is-compact)"), selector);
  }
});

test("review rows align to tool details without the legacy inset or hidden caret", () => {
  assert.match(rules, /not\(\.is-compact\) \{\s*width: 100%;\s*min-width: 0;\s*margin: 0;/);
  assert.match(rules, /\.review-change-card-caret \{\s*opacity: 1;/);
  assert.match(rules, /\.review-change-card-body \{\s*margin: 4px 0 6px;/);
});

test("review paths, counts and expanded content use transcript reading metrics", () => {
  assert.match(rules, /\.review-change-card-path, \.review-change-card-counts\.diff-counts[\s\S]*?font-family: var\(--font-sans\);[\s\S]*?font-size: var\(--text-base\);/);
  assert.match(rules, /\.review-change-diff, \.diff-line, \.diff-line-text, \.diff-line-sign,[\s\S]*?font-family: var\(--font-sans\);[\s\S]*?font-size: var\(--text-base\);[\s\S]*?line-height: var\(--chat-reading-leading\);/);
  assert.doesNotMatch(rules, /\.diff-count-(?:add|del)\s*\{/);
});
