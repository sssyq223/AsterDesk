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

test("medium composers preserve grouped controls and permission labels", () => {
  const medium = block(760);
  assert.doesNotMatch(medium, /display: contents/);
  assert.match(block(640), /display: contents/);
  assert.doesNotMatch(medium, /composer-permission \.mode-chip > span[\s\S]*display: none/);
});

test("narrow composers collapse permission and worktree text while retaining model and context values", () => {
  const narrow = block(640);
  assert.match(narrow, /composer-permission \.mode-chip > span[\s\S]*display: none/);
  assert.match(narrow, /composer-worktree-chip \.composer-worktree-name,[\s\S]*display: none/);
  assert.doesNotMatch(narrow, /context-inspector-ring-value|composer-model-thinking-model/);
  assert.doesNotMatch(css, /@container main-pane/);
});
