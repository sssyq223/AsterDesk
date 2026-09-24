import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const chrome = readFileSync(new URL("../src/styles/chrome.css", import.meta.url), "utf8");
const panel = readFileSync(new URL("../src/styles/work-panel.css", import.meta.url), "utf8");

test("maximized work-panel shell keeps rounded corners while preserving preview chrome insets", () => {
  const rule = chrome.match(/\.app-shell\.work-panel-maximized\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(rule, /--preview-chrome-inset: 8px/);
  assert.match(rule, /--preview-chrome-action-lane: calc\(var\(--ds-control-size\) \+ 8px\)/);
  assert.match(rule, /border-radius: var\(--radius-lg\)/);
  assert.match(rule, /overflow: hidden/);
  assert.match(panel, /\.work-panel\.is-maximized\s*\{[^}]*flex: 1 1 auto;[^}]*max-width: none;/);
});
