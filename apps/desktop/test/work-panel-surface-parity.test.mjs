import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = read("../src/styles/tokens.css");
const workPanel = read("../src/styles/work-panel.css");
const browserPage = read("../resources/plugins/pi.browser/views/browser.html");

/** `--name: #rrggbb;` inside a selector's block. */
function tokenHex(source, selector, name) {
  const start = source.indexOf(selector);
  assert.notEqual(start, -1, `missing ${selector}`);
  const body = source.slice(start + selector.length);
  const match = body.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6});`));
  assert.ok(match, `missing --${name} in ${selector}`);
  return match[1].toLowerCase();
}

/** `--name: 0.9672;` inside a selector's block. */
function tokenNumber(source, selector, name) {
  const start = source.indexOf(selector);
  assert.notEqual(start, -1, `missing ${selector}`);
  const body = source.slice(start + selector.length);
  const match = body.match(new RegExp(`--${name}:\\s*([0-9.]+);`));
  assert.ok(match, `missing --${name} in ${selector}`);
  return Number(match[1]);
}

/**
 * OKLCH lightness -> `#rrggbb` for the achromatic shell ladder (D604). The
 * columns are `oklch(from <seed> <L> <chroma> h)`, so the neutral default is
 * decided by L alone; this reproduces what the renderer paints at chroma 0
 * instead of pinning a second copy of the hex the token no longer holds.
 */
function neutralHex(L) {
  // C = 0 collapses Oklab to a single grey axis: linear RGB = L^3 on all three
  // channels, then the sRGB transfer curve and 8-bit rounding.
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const linear = Math.pow(clamp(L), 3);
  const encoded =
    linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  const channel = Math.round(255 * clamp(encoded)).toString(16).padStart(2, "0");
  return `#${channel}${channel}${channel}`;
}

const darkDock = tokenHex(
  tokens,
  ':root,\n:root[data-theme="dark"] {',
  "gray-800",
);
const lightDock = neutralHex(
  tokenNumber(tokens, ':root[data-theme="light"] {', "ds-shell-l-dock-light"),
);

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

test("both column boundaries carry the same 1px hairline", () => {
  // D603 allowed one hairline on the sidebar's conversation edge; the dock edge
  // next to it stayed bare, so the two sides of one seam followed different
  // rules and the light tone step (#ffffff -> #f4f7fa) had to carry the whole
  // boundary. Both are overlays, so neither column's animated width gains a
  // pixel. Dropping either one puts the seam back to a single-sided edge. Both
  // paint the opaque seam token: the translucent `--ds-border-default` would
  // composite over the #000000 rail and the #212121 dock into two different
  // lines, which is exactly the asymmetry this rule removes.
  const chromeCss = read("../src/styles/chrome.css");
  const sidebar = chromeCss.match(/\n\.sidebar::after\s*\{[^}]*\}/)?.[0] ?? "";
  const dock = workPanel.match(/\n\.work-panel::before\s*\{[^}]*\}/)?.[0] ?? "";
  for (const [name, block] of [
    ["sidebar::after", sidebar],
    ["work-panel::before", dock],
  ]) {
    assert.match(block, /width:\s*1px/, name);
    assert.match(block, /background:\s*var\(--ds-border-seam\)/, name);
    assert.match(block, /pointer-events:\s*none/, name);
  }
  assert.match(sidebar, /right:\s*0/);
  assert.match(dock, /left:\s*0/);
  // Maximized, the dock abuts the sidebar, which already paints this boundary.
  assert.match(
    workPanel,
    /\.app-shell\.work-panel-maximized \.work-panel::before\s*\{\s*display:\s*none;/,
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
