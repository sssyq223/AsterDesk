import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const css = readFileSync(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");

test("narrow composer keeps the action rail on one line when attachments add height", () => {
  const block = css.slice(css.indexOf("@media (max-width: 720px)"));
  assert.match(block, /\.composer-toolbar \{ flex-wrap: nowrap;/);
  assert.match(block, /\.composer-toolbar \.composer-left,[\s\S]*?\.composer-toolbar \.composer-right \{ flex-wrap: nowrap;/);
  assert.match(block, /\.composer-toolbar \.composer-right \{[\s\S]*?flex: 1 1 auto;[\s\S]*?min-width: 0;[\s\S]*?justify-content: space-between;/);
  assert.match(block, /\.composer-toolbar \.composer-permission \{ min-width: 0; max-width: 116px;/);
  assert.match(block, /\.composer-toolbar \.composer-model-thinking-chip \{ width: 100%; min-width: 0;/);
  assert.match(block, /\.composer-toolbar \.composer-model-thinking-level \{ max-width: 48px;/);
  assert.match(composer, /<ComposerToolbar/);
  assert.match(composer, /<ComposerImageAttachments/);
});
