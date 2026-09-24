import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const css = readFileSync(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
const tokens = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
const modelPicker = readFileSync(new URL("../src/features/chat/composer/ComposerModelPicker.tsx", import.meta.url), "utf8");
const toolbar = readFileSync(new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url), "utf8");

test("model and permission chips align glyphs and labels on the same optical center", () => {
  assert.match(css, /\.composer-toolbar :is\(\.composer-model-thinking-chip, \.composer-permission \.mode-chip\)\s*\{[^}]*align-items: center;[^}]*line-height: var\(--leading-none\);/);
  assert.match(css, /\.composer-toolbar :is\(\.composer-model-thinking-chip, \.composer-permission \.mode-chip\) > span,[\s\S]*?display: inline-flex;[^}]*line-height: var\(--leading-none\);/);
  // The chips need a line box of exactly 1 to sit on one optical center, so pin
  // the token's value as well: the stylesheet must use the token, and the token
  // must still be 1.
  assert.match(tokens, /--leading-none:\s*1;/);
  assert.match(css, /\.composer-toolbar :is\(\.composer-model-thinking-chip, \.composer-permission \.mode-chip\) > svg \{ display: block; \}/);
  assert.doesNotMatch(modelPicker, /className="composer-model-thinking-icon"/);
  assert.match(toolbar, /<IconShield size=\{15\}/);
  assert.match(toolbar, /<IconShieldAlert size=\{15\}/);
  assert.doesNotMatch(toolbar, /<IconBot/);
  assert.doesNotMatch(toolbar, /<IconChevronDown size=\{15\}/);
});

test("alignment fix does not alter the 28px toolbar hit targets", () => {
  assert.match(css, /\.composer-toolbar \.icon-btn-square,[\s\S]*?width: 28px;[\s\S]*?height: 28px;/);
  assert.match(css, /\.composer-toolbar \.composer-model-thinking-chip\s*\{[^}]*max-width: 100%;/);
});
