import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const toolbar = readFileSync(new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");

test("stop control keeps the black circular hit target and uses a centered compact white square", () => {
  assert.match(toolbar, /className="stop-btn"[\s\S]*?<IconStop size=\{11\} aria-hidden/);
  assert.match(css, /\.stop-btn\s*\{[^}]*height: 28px;[^}]*width: 28px;[^}]*border-radius: var\(--radius-full\)/);
  assert.match(css, /\.stop-btn > svg \{ display: block; width: 11px; height: 11px; flex: 0 0 11px; \}/);
  assert.match(css, /\.stop-btn\s*\{[^}]*align-items: center;[^}]*justify-content: center;/);
});
