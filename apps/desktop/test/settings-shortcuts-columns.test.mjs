import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/components/settings/KeyboardShortcutsSection.tsx");
const css = read("../src/styles/settings.css");

const block = (selector) =>
  css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([\\s\\S]*?)\\}`))?.[1] ?? "";

test("shortcut rows use two columns under full-width category headings", () => {
  assert.match(source, /className="settings-card-block settings-shortcuts"/);
  assert.match(source, /className="shortcut-map"/);
  // The group is the grid, so its two columns are the row layout.
  const group = block(".settings-shortcuts .shortcut-group");
  assert.match(group, /display: grid;/);
  assert.match(group, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  // Horizontal inset only: the rows carry their own vertical padding, so the
  // card ends where its first and last rows do, like any other settings panel.
  assert.match(group, /padding: 0 16px;/);
  assert.match(css, /container: shortcut-settings \/ inline-size/);
  assert.match(css, /@container shortcut-settings \(min-width: 901px\)/);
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
  assert.doesNotMatch(source, /settings-panel shortcut-map/);
  assert.doesNotMatch(css, /\.settings-panel\.shortcut-map/);
  // A row is bare inside the card; a tinted row would hide the card's edge.
  const row = block(".shortcut-row");
  assert.doesNotMatch(row, /background:/);
  // The heading lives outside the card and outranks the row labels it names, in
  // ink and in case.
  const heading = block(".settings-card-heading");
  assert.match(heading, /color: var\(--ds-text-primary\)/);
  assert.match(heading, /font-size: var\(--text-md-plus\)/);
  assert.doesNotMatch(heading, /text-transform: uppercase/);
  // The page-level reset rides that heading instead of a row of its own, which
  // only pushed the map down.
  assert.match(css, /\.shortcut-section-heading \{[^}]*justify-content: space-between;/);
  assert.match(source, /className="shortcut-section-heading"/);
});

test("layout does not change binding order, recording, disabling or reset actions", () => {
  assert.match(source, /shortcuts\.map\(\(shortcut\) =>/);
  assert.match(source, /setRecordingId\(shortcut\.id\)/);
  assert.match(source, /storeBinding\(shortcut, null, "disabled"\)/);
  assert.match(source, /storeBinding\(shortcut, null, "default"\)/);
  assert.match(source, /saveSettings\(\{ keybindings: \{\} \}\)/);
});
