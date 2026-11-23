import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const css = readFileSync(new URL("../../../packages/chat-ui/src/queued-prompts.css", import.meta.url), "utf8");

test("queue scrollbar is hidden while the card remains scrollable", () => {
  assert.match(css, /\.composer-queued-prompts\s*\{[^}]*overflow-y: auto;[^}]*scrollbar-width: none;[^}]*scrollbar-gutter: auto;[^}]*border-radius: var\(--radius-md, 12px\);/);
  assert.match(css, /\.composer-queued-prompts::-webkit-scrollbar\s*\{[^}]*display: none;[^}]*width: 0;[^}]*height: 0;/);
});

test("queue end drop target does not add a visible blank row", () => {
  assert.match(css, /\.composer-queued-prompts-drop-end\s*\{[^}]*flex: 0 0 1px;[^}]*min-height: 1px;[^}]*height: 1px;[^}]*margin-top: -1px;/);
});
