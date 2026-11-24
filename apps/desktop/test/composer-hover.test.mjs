import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");

test("composer actions share one neutral hover without changing geometry or focus", () => {
  assert.match(css, /--composer-control-hover:\s*color-mix\(in oklab, var\(--ds-text-primary\) 5%, transparent\)/);
  const rule = css.match(/\.composer-toolbar :is\(([\s\S]*?)\):not\(:disabled\):hover\s*\{([^}]+)\}/);
  assert.ok(rule);
  for (const selector of [".composer-plus .icon-btn.icon-btn-square", ".composer-permission .mode-chip", ".composer-model-thinking-chip", ".context-inspector-trigger"]) {
    assert.ok(rule[1].includes(selector), selector);
  }
  assert.equal(rule[2].trim(), "background: var(--composer-control-hover) !important;");
  assert.doesNotMatch(rule[1], /send-btn|stop-btn|focus/);
});

test("the attachment control keeps the toolbar's pill-shaped hit area", () => {
  const rule = css.match(/\.composer-plus \.icon-btn\.icon-btn-square\s*\{([^}]+)\}/);
  assert.ok(rule, "the attachment control rule is missing");
  assert.match(rule[1], /border-radius:\s*var\(--radius-full\)/);
  assert.doesNotMatch(rule[1], /border-radius:\s*0\b/);
  assert.match(rule[1], /margin-left:\s*4px/);
});
