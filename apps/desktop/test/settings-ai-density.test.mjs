import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = read("../src/styles/settings.css");
const page = read("../src/features/settings/SettingsPage.tsx");
const scope = css.slice(
  css.indexOf("/* Global AI:"),
  css.indexOf("/* Shortcut categories"),
);
const block = css.slice(css.indexOf(".settings-ai {"), css.indexOf("}", css.indexOf(".settings-ai {")));

test("AI density changes are scoped to the AI tab without changing settings callbacks", () => {
  assert.match(page, /tab === "ai" && settings && \(\s*<div className="settings-stack settings-ai">/);
  assert.equal((page.match(/settings-stack settings-ai/g) ?? []).length, 1);
  assert.match(page, /defaultPermissionMode: mode as GlobalPermissionMode/);
  assert.match(page, /saveSettings\(\{ defaultMode: value \}\)/);
  assert.match(page, /saveSettings\(\{ enterToSend: !settings.enterToSend \}\)/);
  // The stack spans the pane: the 1040px reading cap left the right of a wide
  // window empty. Rows keep their own control widths.
  assert.match(block, /width: 100%;/);
  assert.doesNotMatch(block, /max-width:/);
  assert.match(scope, /\.settings-ai > \.settings-card-block \{ margin-bottom: 0; \}/);
  assert.match(scope, /\.settings-ai \.settings-row \{[^}]*padding: 11px 16px;/);
});

test("descriptions use available space and narrow content stacks controls without clipping", () => {
  const descriptionRule = scope.match(/\.settings-ai \.settings-row-desc \{[^}]*\}/)?.[0] ?? "";
  assert.match(descriptionRule, /max-width: none; overflow-wrap: anywhere;/);
  assert.doesNotMatch(descriptionRule, /white-space: nowrap|text-overflow: ellipsis|display: none/);
  assert.match(scope, /container: ai-settings \/ inline-size/);
  assert.match(scope, /@container ai-settings \(max-width: 640px\)/);
  assert.match(scope, /\.settings-ai \.settings-row-control \{ max-width: 100%; width: 100%; justify-content: flex-start; \}/);
  // The default 62ch contract remains for unrelated settings pages.
  assert.match(css, /\n\.settings-row-desc \{[^}]*max-width: 62ch;/);
});

test("live voice cards keep descriptions inside the panel and match the AI stack density", () => {
  const primitives = read("../src/features/settings/primitives.tsx");
  const liveVoice = read("../src/features/settings/voice/LiveVoiceSettings.tsx");
  assert.match(primitives, /description\?: ReactNode/);
  assert.match(primitives, /className="settings-card-desc"/);
  assert.match(liveVoice, /<SettingsCard\s+key=\{adapter\}\s+title=\{title\}\s+description=\{t\(`liveVoice\.adapters\.\$\{adapter\}\.description`\)\}/);
  assert.match(liveVoice, /<SettingsCard\s+title=\{t\("liveVoice\.title"\)\}\s+description=\{t\("liveVoice\.description"\)\}/);
  assert.doesNotMatch(liveVoice, /<p className="settings-row-desc">/);
  // The nested live voice stack must not add its own card margins on top of
  // the outer AI stack gap, which made the lower cards look oversized.
  assert.match(scope, /\.settings-ai \.live-voice-settings \{ gap: 18px; \}/);
  assert.match(scope, /\.settings-ai \.live-voice-settings > \.settings-card-block \{ margin-bottom: 0; \}/);
  const cardDescRule = css.match(/\n\.settings-card-desc \{[^}]*\}/)?.[0] ?? "";
  assert.match(cardDescRule, /padding: 12px 16px 0;/);
  assert.match(scope, /\.settings-ai \.settings-card-desc \{ max-width: none; overflow-wrap: anywhere; \}/);
});
