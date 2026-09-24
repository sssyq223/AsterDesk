import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/components/settings/KeyboardShortcutsSection.tsx");
const css = read("../src/styles/settings.css");

test("shortcut rows use two columns under full-width category headings", () => {
  assert.match(source, /className="settings-card-block settings-shortcuts"/);
  assert.match(css, /\.settings-shortcuts \.shortcut-group \{[\s\S]*?display: grid;[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.settings-shortcuts \.shortcut-group \{[\s\S]*?padding-inline: 8px;/);
  assert.match(css, /\.settings-shortcuts \.shortcut-group-label \{ grid-column: 1 \/ -1;/);
  assert.match(css, /container: shortcut-settings \/ inline-size/);
  assert.match(css, /@container shortcut-settings \(max-width: 900px\)/);
  assert.match(css, /@container shortcut-settings \(max-width: 440px\)/);
});

test("layout does not change binding order, recording, disabling or reset actions", () => {
  assert.match(source, /shortcuts.map\(\(shortcut\) =>/);
  assert.match(source, /setRecordingId\(shortcut.id\)/);
  assert.match(source, /storeBinding\(shortcut, null, "disabled"\)/);
  assert.match(source, /storeBinding\(shortcut, null, "default"\)/);
  assert.match(source, /saveSettings\(\{ keybindings: \{\} \}\)/);
});
