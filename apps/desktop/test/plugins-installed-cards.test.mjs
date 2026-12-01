import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const installed = readFileSync(
  new URL("../src/features/plugins/InstalledPluginsPanel.tsx", import.meta.url),
  "utf8",
);
const pagesrc = readFileSync(new URL("../src/pages/PluginsPage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/plugins.css", import.meta.url), "utf8");

/**
 * The installed surface used one horizontal row per plugin, which forced the
 * update button, the scope pill, the panel action, the settings action and the
 * overflow menu onto a single line. It reads as the same tile grid the market
 * uses: identity, description, permission chips, then actions.
 */
test("installed plugins render as the market card grid, not a row list", () => {
  assert.match(installed, /className="plugins-card-grid"/);
  assert.match(installed, /role="list"/);
  assert.match(installed, /"plugins-card",\s*\n\s*"plugins-card-owned"/);
  assert.doesNotMatch(installed, /"plugins-list"/);
  assert.doesNotMatch(installed, /"plugins-row",/);
});

/**
 * One grid, not one per status group. A per-group grid gave every small group
 * its own single-column grid, which is the same vertical stack the row layout
 * had — three plugins, three banners.
 */
test("the grid is flat, so status groups cannot each own a column", () => {
  assert.doesNotMatch(installed, /<section key=\{group\.id\}/);
  assert.doesNotMatch(installed, /installedGroups\.map/);
  assert.match(installed, /installedGroups\.flatMap\(\(group\) => group\.rows\)/);
  assert.equal((installed.match(/className="plugins-card-grid"/g) ?? []).length, 1);
});

test("each installed card carries its own enable switch", () => {
  assert.match(installed, /role="switch"/);
  assert.match(installed, /aria-checked=\{plugin\.enabled\}/);
  assert.match(installed, /"settings-toggle",\s*\n\s*"plugins-card-switch",/);
  assert.match(installed, /await api\.disablePlugin\(plugin\.id\)/);
  assert.match(installed, /await api\.enablePlugin\(plugin\.id\)/);
});

test("the switch takes the card's top-right corner", () => {
  const rule = css.match(/\.plugins-card-switch\s*\{[^}]*\}/)?.[0] ?? "";
  // Positioned, not inline: the head is inside the hit target now, and a
  // button cannot be nested in another button.
  assert.match(rule, /position:\s*absolute/);
  assert.match(rule, /top:\s*12px/);
  assert.match(rule, /right:\s*12px/);
});

test("the tile is a container, so hovering must not lift it", () => {
  const rule = css.match(/\.plugins-card-owned:hover\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(rule, /transform:\s*none/);
  assert.match(rule, /box-shadow:\s*none/);
});

/**
 * The card shows what it does and which permissions it wants; high-risk grants
 * are the red chips. Hiding those behind a dialog made the installed tile the
 * one place you could not see them.
 */
test("the card shows the description and permission chips inline", () => {
  assert.match(installed, /<PermissionChips permissions=\{plugin\.permissions\} \/>/);
  assert.match(installed, /className="plugins-card-desc"/);
  const clamp = css.match(/\.plugins-card-owned \.plugins-card-desc\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(clamp, /-webkit-line-clamp:\s*3/);
});

/**
 * The tile shows everything a details dialog used to repeat: name, version,
 * description and permission chips. A dialog that only echoed those was noise,
 * so it is gone along with the control that opened it.
 */
/**
 * The market card opens its sheet on a click, so the installed card has to as
 * well: an identical tile that ignored every click read as broken.
 */
test("the installed tile opens the same detail sheet the market card does", () => {
  assert.match(installed, /className="plugins-card-hit"/);
  assert.match(installed, /onClick=\{\(\) => void openDetail\(plugin\.id\)\}/);
  assert.match(installed, /aria-label=\{t\("plugins\.viewDetailsOf"/);
});

test("there is no separate details dialog to duplicate the card", () => {
  assert.doesNotMatch(installed, /PluginFactsDialog/);
  assert.doesNotMatch(installed, /setDetail\(/);
  assert.doesNotMatch(installed, /plugins-modal/);
  assert.doesNotMatch(css, /\.plugins-facts-modal/);
  assert.doesNotMatch(css, /\.plugins-card-detail-btn/);
});

/**
 * An update is announced where it can be acted on. The page-wide banner only
 * repeated what the card's own update action already said.
 */
test("updates are surfaced on the card, not in a page banner", () => {
  assert.doesNotMatch(pagesrc, /plugins-alert/);
  assert.doesNotMatch(pagesrc, /applyAutoUpdates/);
  const updateButton = installed.match(/\{update \? \([\s\S]*?\) : null\}/)?.[0] ?? "";
  assert.match(updateButton, /variant="primary"/);
  assert.match(updateButton, /t\("plugins\.updateNow"\)/);
});

test("the card keeps the update, scope and row-menu affordances", () => {
  assert.match(installed, /<ScopeControl/);
  assert.match(installed, /compact/);
  assert.match(installed, /queueInstall\(\{/);
  assert.match(installed, /<AnchoredMenu/);
});
