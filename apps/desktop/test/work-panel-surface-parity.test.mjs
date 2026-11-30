import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = read("../src/styles/tokens.css");
const workPanel = read("../src/styles/work-panel.css");
const browserPage = read("../resources/plugins/pi.browser/views/browser.html");

/** `--name: #rrggbb;` inside the `:root` / `:root[data-theme="light"]` block. */
function tokenHex(source, selector, name) {
  const start = source.indexOf(selector);
  assert.notEqual(start, -1, `missing ${selector}`);
  const body = source.slice(start + selector.length);
  const match = body.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6});`));
  assert.ok(match, `missing --${name} in ${selector}`);
  return match[1].toLowerCase();
}

const darkDock = tokenHex(
  tokens,
  ':root,\n:root[data-theme="dark"] {',
  "gray-800",
);
const lightDock = tokenHex(tokens, ':root[data-theme="light"] {', "ds-bg-dock");

/** The declared value of `--bg` in the first rule whose selector matches. */
function declaredBg(selector) {
  const start = browserPage.indexOf(selector);
  assert.notEqual(start, -1, `missing ${selector}`);
  const block = browserPage.slice(start).match(/\{([^}]*)\}/);
  assert.ok(block, `missing body for ${selector}`);
  const value = block[1].match(/--bg:\s*(#[0-9a-fA-F]{6});/);
  assert.ok(value, `missing --bg in ${selector}`);
  return value[1].toLowerCase();
}

test("the docked browser page takes the dock paper in both themes", () => {
  // A page a few steps off `--ds-bg-dock` leaves a band between the
  // conversation and the browser that reads as a thick divider (D297, D603).
  assert.equal(
    declaredBg(':root[data-pi-plugin-panel-shape="view"]'),
    darkDock,
    "docked browser must paint the dark dock tone",
  );
  assert.equal(
    declaredBg(
      ':root[data-base="light"][data-pi-plugin-panel-shape="view"]',
    ),
    lightDock,
    "docked browser must paint the light dock tone",
  );
});

test("a standalone panel window keeps a window tone, not the dock tone", () => {
  // Only the embedded shape is the panel's own paper. The same document opens
  // in its own BrowserWindow, whose native background is the window tone.
  assert.notEqual(declaredBg(":root {"), darkDock);
  assert.notEqual(declaredBg(':root[data-base="light"] {'), lightDock);
});

test("the URL row carries no rule against the page", () => {
  // The surface itself is the header; a 1px line on the panel paper is the
  // last leftover stroke D297 forbids.
  const start = browserPage.indexOf(".chrome {");
  assert.notEqual(start, -1);
  const block = browserPage.slice(start).match(/\{([^}]*)\}/);
  assert.ok(block);
  assert.doesNotMatch(block[1], /border-bottom/);
  assert.doesNotMatch(block[1], /border:\s*1px/);
  assert.match(block[1], /background:\s*var\(--bg\)/);
});

test("the dock column and its strips resolve to one tone", () => {
  // Same invariant on the renderer side: the strip tokens alias the dock so
  // no inner band can stand out as a divider.
  assert.equal(
    (
      tokens.match(/--ds-bg-dock-raised:\s*var\(--ds-bg-dock\);/g) ?? []
    ).length,
    2,
    "raised strips must alias the dock tone in both theme blocks",
  );
  assert.match(
    workPanel,
    /\.work-panel\s*\{[\s\S]*?background:\s*var\(--ds-bg-dock\)/,
  );
  assert.match(
    workPanel,
    /\.work-panel-body\s*\{[\s\S]*?background:\s*var\(--ds-bg-dock\)/,
  );
});

test("no dock surface paints `--ds-bg-app`, which is not a token", () => {
  // A `var(--ds-bg-app)` declaration loses at computed-value time, so the rule
  // silently paints nothing. Any such use is a dead surface, not a tone.
  for (const [name, source] of [
    ["work-panel.css", workPanel],
    ["browser.html", browserPage],
  ]) {
    assert.doesNotMatch(source, /var\(--ds-bg-app\)/, name);
  }
});
