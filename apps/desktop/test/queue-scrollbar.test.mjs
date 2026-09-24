import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const css = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");

test("queue scrollbar stays inside the rounded card with a transparent track", () => {
  assert.match(css, /\.composer-queued-prompts\s*\{[^}]*box-sizing: border-box;[^}]*scrollbar-gutter: stable;[^}]*border-radius: var\(--radius-md\);/);
  assert.match(css, /\.composer-queued-prompts::-webkit-scrollbar\s*\{ width: 8px; \}/);
  assert.match(css, /\.composer-queued-prompts::-webkit-scrollbar-track\s*\{ background: transparent; \}/);
  assert.match(css, /\.composer-queued-prompts::-webkit-scrollbar-thumb\s*\{[^}]*border: 2px solid transparent;[^}]*background-clip: padding-box;/);
});

test("queue end drop target does not add a visible blank row", () => {
  assert.match(css, /\.composer-queued-prompts-drop-end\s*\{[^}]*flex: 0 0 1px;[^}]*min-height: 1px;[^}]*height: 1px;[^}]*margin-top: -1px;/);
});
