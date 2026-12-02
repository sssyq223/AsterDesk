import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
function block(width) {
  const marker = `@container composer-stack (max-width: ${width}px)`;
  const start = css.indexOf(marker);
  assert.ok(start >= 0, `missing composer-width breakpoint: ${width}`);
  const begin = css.indexOf("{", start);
  let depth = 0;
  for (let i = begin; i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(begin + 1, i);
  }
  throw new Error("unclosed container");
}

test("composer groups stay intact across the compact breakpoints", () => {
  const medium = block(760);
  assert.doesNotMatch(medium, /display: contents/);
  assert.doesNotMatch(block(640), /display: contents/);
  assert.doesNotMatch(medium, /composer-permission \.mode-chip > span[\s\S]*display: none/);
  assert.doesNotMatch(medium, /\.composer-model-thinking-level,\s*\.composer-model-thinking-dot\s*\{[^}]*display: none/);
  assert.doesNotMatch(medium, /\.composer-model-thinking-chevron\s*\{[^}]*display: none/);
});

test("640px drops the worktree trigger while model and reasoning labels stay", () => {
  const compact = block(640);
  assert.match(compact, /composer-permission \.mode-chip > span[\s\S]*display: none/);
  assert.match(compact, /\.composer-toolbar \.composer-worktree \{\s*display: none;/);
  assert.doesNotMatch(compact, /composer-worktree-chip \.composer-worktree-name/);
  assert.doesNotMatch(compact, /\.composer-model-thinking-level,\s*\.composer-model-thinking-dot\s*\{[^}]*display: none/);
  assert.doesNotMatch(compact, /\.composer-model-thinking-chevron\s*\{[^}]*display: none/);
  const narrow = block(400);
  assert.match(narrow, /\.composer-toolbar \.composer-model-thinking-level,\s*\.composer-toolbar \.composer-model-thinking-dot,\s*\.composer-toolbar \.composer-model-thinking-chevron\s*\{[^}]*display: none/);
  assert.doesNotMatch(narrow, /context-inspector-ring-value|composer-model-thinking-model/);
  assert.doesNotMatch(css, /@container main-pane/);
});
