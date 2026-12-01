import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/components/settings/KeyboardShortcutsSection.tsx");
const css = read("../src/styles/settings.css");

test("shortcut rows use two columns under full-width category headings", () => {
  assert.match(source, /className="settings-card-block settings-shortcuts"/);
  assert.match(css, /\.settings-shortcuts \.shortcut-group \{[\s\S]*?display: grid;[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.settings-shortcuts \.shortcut-group \{[\s\S]*?padding: 12px 16px 16px;/);
  assert.match(css, /\.settings-shortcuts \.shortcut-group-label \{[\s\S]*?grid-column: 1 \/ -1;/);
  assert.match(css, /container: shortcut-settings \/ inline-size/);
  assert.match(css, /@container shortcut-settings \(max-width: 900px\)/);
  assert.match(css, /@container shortcut-settings \(max-width: 440px\)/);
});

/*
 * The group is the card. It used to be one panel for the whole map, with rows
 * tinted the same tone as the panel behind them, so no boundary showed and the
 * page read as a single undifferentiated sheet.
 */
test("each shortcut group is its own card under a readable heading", () => {
  assert.match(source, /className="settings-panel shortcut-group"/);
  assert.match(source, /className="shortcut-map"/);
  assert.doesNotMatch(source, /settings-panel shortcut-map/);
  assert.doesNotMatch(css, /\.settings-panel\.shortcut-map/);
  // A row is bare inside the card; a tinted row would hide the card's edge.
  const row = css.match(/\.shortcut-row \{[^}]*\}/)?.[0] ?? "";
  assert.doesNotMatch(row, /background:/);
  // The heading outranks the row labels it names, in ink and in case.
  const label = css.match(/\.shortcut-group-label \{[^}]*\}/)?.[0] ?? "";
  assert.match(label, /color: var\(--ds-text-primary\)/);
  assert.match(label, /font-size: var\(--text-md-plus\)/);
  assert.doesNotMatch(label, /text-transform: uppercase/);
});

test("layout does not change binding order, recording, disabling or reset actions", () => {
  assert.match(source, /shortcuts.map\(\(shortcut\) =>/);
  assert.match(source, /setRecordingId\(shortcut.id\)/);
  assert.match(source, /storeBinding\(shortcut, null, "disabled"\)/);
  assert.match(source, /storeBinding\(shortcut, null, "default"\)/);
  assert.match(source, /saveSettings\(\{ keybindings: \{\} \}\)/);
});
