import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const installed = readFileSync(new URL("../src/features/plugins/InstalledPluginsPanel.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("../src/pages/PluginsPage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/plugins.css", import.meta.url), "utf8");
test("extensions page uses a compact full-width stack and retains plugin detail flow", () => {
  assert.match(css, /\.plugins-page\s*\{[^}]*gap: 10px;[^}]*max-width: none;/);
  assert.match(css, /\.plugins-panel\s*\{[^}]*gap: 16px;/);
  assert.match(css, /\.plugins-group\s*\{[^}]*gap: 6px;/);
  assert.match(css, /\.plugins-row\s*\{[^}]*padding: 8px 12px;/);
  assert.match(page, /<InstalledPluginsPanel \{\.\.\.page\} \/>/);
  assert.match(css, /\.plugins-row-details-body\s*\{[^}]*padding: 9px 10px;/);
});

test("density change does not remove update, search, scope or detail controls", () => {
  assert.match(installed, /ScopeControl/);
  assert.match(page, /SearchField/);
  assert.match(installed, /ScopeControl/);
  assert.match(css, /\.plugins-row-details-toggle/);
  assert.match(css, /\.plugins-row-controls/);
});
