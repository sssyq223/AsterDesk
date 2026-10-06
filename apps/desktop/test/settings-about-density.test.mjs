import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const page = readFileSync(new URL("../src/features/settings/SettingsPage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/settings.css", import.meta.url), "utf8");
const scope = css.slice(css.indexOf("/* About page:"));

test("About page uses a full-width compact information stack", () => {
  assert.match(page, /tab === "about" && \(\s*<div className="settings-stack settings-about">/);
  assert.match(scope, /\.settings-about\s*\{[^}]*max-width: none;[^}]*gap: 18px;/);
  assert.match(scope, /\.settings-about > \.settings-card-block \{ margin-bottom: 0; \}/);
  assert.match(scope, /\.settings-about \.settings-row \{[^}]*min-height: 44px;[^}]*padding: 8px 12px;/);
  assert.match(scope, /\.settings-about \.settings-row-desc \{ max-width: none; overflow-wrap: anywhere;/);
});

test("About content and developer controls remain available and responsive", () => {
  for (const token of ["settings.application", "settings.logs", "settings.feedback", "UpdatesRow", "DeveloperSection"]) assert.match(page, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(scope, /@container about-settings \(max-width: 640px\)/);
  assert.match(scope, /\.settings-about \.settings-row-control \{ width: 100%; max-width: 100%; justify-content: flex-start;/);
  assert.doesNotMatch(scope, /display:\s*none/);
});
