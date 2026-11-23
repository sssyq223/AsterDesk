import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("null-rendering steps and bodies containing only hidden/empty steps leave layout", async () => {
  const css = await readFile(new URL("../../../packages/chat-ui/src/messages.css", import.meta.url), "utf8");
  assert.match(css, /\.turn-process-step:empty,\s*\.turn-process-body:not\(:has\(> :not\(\[hidden\]\):not\(:empty\)\)\)\s*\{\s*display: none;/);
});

test("live thinking shares the prose inset instead of adding legacy top padding", async () => {
  const css = await readFile(new URL("../../../packages/chat-ui/src/messages.css", import.meta.url), "utf8");
  const block = css.match(/\.turn-process-step > \.tool-activity-thinking-inline\s*\{([^}]+)\}/)?.[1];
  assert.ok(block);
  assert.match(block, /margin: 0;/);
  assert.match(block, /padding: 0;/);
  assert.doesNotMatch(block, /padding-top:/);
});
