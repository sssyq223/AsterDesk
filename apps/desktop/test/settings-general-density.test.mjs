import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const page = read("../src/features/settings/SettingsPage.tsx");
const css = read("../src/styles/settings.css");
const scope = css.slice(
  css.indexOf("/* General settings share AI's"),
  css.indexOf(".agent-capability-row[tabindex=\"0\"]"),
);
const block = css.slice(css.indexOf(".settings-general {"), css.indexOf("}", css.indexOf(".settings-general {")));

test("General settings fill the content pane with a compact stack without affecting other tabs", () => {
  assert.match(page, /tab === "general" && settings && \(\s*<div className="settings-stack settings-general">/);
  assert.equal((page.match(/settings-stack settings-general/g) ?? []).length, 1);
  // The stack spans the pane: a fixed reading cap left the right of a wide
  // window empty while the nav rail kept its width. About keeps its own cap.
  assert.match(block, /width: 100%;/);
  assert.doesNotMatch(block, /max-width:/);
  assert.match(scope, /gap: 18px;/);
  assert.match(scope, /\.settings-general > \.settings-card-block \{ margin-bottom: 0; \}/);
  assert.match(scope, /padding: 11px 16px;/);
  assert.match(scope, /\.settings-general \.settings-row-desc \{ max-width: none; overflow-wrap: anywhere;/);
  assert.doesNotMatch(scope, /font-size:|display: none|text-overflow:/);
});

test("font-size and custom proxy controls can wrap within narrow content columns", () => {
  assert.match(scope, /container: general-settings \/ inline-size;/);
  assert.match(scope, /@container general-settings \(max-width: 640px\)/);
  assert.match(scope, /\.settings-general \.settings-row-control \{ max-width: 100%; width: 100%; justify-content: flex-start;/);
  assert.match(scope, /\.settings-general \.settings-proxy-control, \.settings-general \.settings-font-size \{ min-width: 0; max-width: 100%;/);
  assert.match(scope, /\.settings-general \.settings-font-size \.settings-segment \{ flex-wrap: wrap;/);
  for (const component of ["ThemeRow", "LanguageRow", "FontFamilyRow", "FontSizeRow", "NetworkProxySection"]) {
    assert.ok(page.includes(`<${component} settings={settings} saveSettings={saveSettings} />`));
  }
});
