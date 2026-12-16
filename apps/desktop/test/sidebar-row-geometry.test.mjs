import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Leading-column geometry, asserted as rendered pixels rather than token names.
 *
 * Every row in the left rail — new chat, private assistant, open project, new
 * task, the footer settings entry, and each Settings rail item — is meant to
 * land its glyph on one left edge and its label on another, and every hover
 * pill is meant to be one height. Those numbers were tuned against rendered
 * pixels, and a test that only checks "this rule mentions a token" cannot catch
 * a stray literal: the rule still reads as tokenised while the row lands
 * somewhere else. So resolve the arithmetic the browser would do and assert the
 * resulting numbers.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = read("../src/styles/tokens.css");
const settings = read("../src/styles/settings.css");
const chrome = read("../src/styles/chrome.css");
const overrides = read("../src/styles/theme-overrides.css");

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "");

/** Body of `selector { ... }`, comments removed. */
function ruleBody(source, selector) {
  // Match at a line start: `.settings-nav-scroll` also occurs as the tail of
  // `.settings-shell-full .settings-nav-scroll`, and an unanchored search finds
  // that longer selector first and reads the wrong block.
  const css = stripComments(source);
  const literal = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "\\-");
  const match = css.match(new RegExp(`(?:^|\\n)${literal} \\{`));
  assert.ok(match, `missing ${selector} rule`);
  const open = match.index + match[0].length - 1;
  // Brace counting must walk the same string that was searched, or a comment
  // containing a brace closes the block early and the body swallows later rules.
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  assert.fail(`unterminated ${selector}`);
}

/** Last declared value of `property` in `selector`, as written. */
function declared(source, selector, property) {
  const body = ruleBody(source, selector);
  const all = [...body.matchAll(new RegExp(`(?:^|[;{])\\s*${property}\\s*:\\s*([^;]+)`, "g"))];
  assert.ok(all.length > 0, `${selector} declares no ${property}`);
  return all.at(-1)[1].trim();
}

/** Raw value of a shared geometry token. */
function rawToken(name) {
  const match = tokens.match(new RegExp(`--${name}:\\s*([^;]+);`));
  assert.ok(match, `missing --${name}`);
  return match[1].trim();
}

/** px value of `--name`, resolving one level of `calc(var(--other) - Npx)`. */
function tokenPx(name) {
  const value = rawToken(name);
  const calc = value.match(/^calc\(\s*var\((--[a-z0-9-]+)\)\s*([+-])\s*([0-9.]+)px\s*\)$/i);
  if (calc) {
    const base = tokenPx(calc[1].slice(2));
    const delta = Number(calc[3]);
    return calc[2] === "+" ? base + delta : base - delta;
  }
  const plain = value.match(/^(-?[0-9.]+)px$/);
  assert.ok(plain, `--${name} is neither a plain px nor a single calc: ${value}`);
  return Number(plain[1]);
}

/** Resolve a length that is either `Npx` or a bare `var(--token)`. */
function lengthOf(value) {
  const trimmed = value.trim();
  const token = trimmed.match(/^var\((--[a-z0-9-]+)\)$/);
  if (token) return tokenPx(token[1].slice(2));
  const plain = trimmed.match(/^(-?[0-9.]+)px$/);
  assert.ok(plain, `cannot resolve length: ${trimmed}`);
  return Number(plain[1]);
}

/** Left edge contributed by a `padding` shorthand. */
function paddingLeftOf(source, selector) {
  const parts = declared(source, selector, "padding").split(/\s+(?![^(]*\))/);
  const index = parts.length === 1 ? 0 : parts.length === 2 || parts.length === 3 ? 1 : 3;
  return lengthOf(parts[index]);
}

const GUTTER = tokenPx("ds-sidebar-gutter");
const INSET = tokenPx("ds-sidebar-row-inset");
const ICON = tokenPx("ds-sidebar-icon-size");
const GAP = tokenPx("ds-sidebar-icon-gap");
const ROW_HEIGHT = tokenPx("ds-sidebar-row-height");

// The tuned values. Changing one of these is a design decision, not a tweak.
const ICON_LEFT_EDGE = 18;
const LABEL_LEFT_EDGE = 37;
const ROW_BAND = 34;

test("the shared row inset derives from the gutter instead of restating it", () => {
  assert.equal(GUTTER, ICON_LEFT_EDGE, "--ds-sidebar-gutter is the icon left edge");
  assert.equal(INSET, GUTTER - 8, "row inset is the gutter less the 8px body padding");
});

test("a settings rail row lands its icon on the gutter and its label on 37", () => {
  const scrollPadding = paddingLeftOf(settings, ".settings-nav-scroll");
  const rowPadding = lengthOf(declared(settings, ".settings-nav-item", "padding").split(/\s+(?![^(]*\))/).at(-1));
  assert.equal(scrollPadding + rowPadding, ICON_LEFT_EDGE, "settings rail icon left edge");
  assert.equal(scrollPadding + rowPadding + ICON + GAP, LABEL_LEFT_EDGE, "settings rail label left edge");
});

test("every leading-column row shares one icon column, gap and inset", () => {
  for (const [source, selector] of [
    [chrome, ".sidebar-primary-action"],
    [overrides, ".footer-settings"],
    [settings, ".settings-nav-item"],
  ]) {
    assert.equal(declared(source, selector, "gap"), "var(--ds-sidebar-icon-gap)", `${selector} gap`);
    const padding = declared(source, selector, "padding");
    assert.ok(
      padding.endsWith("var(--ds-sidebar-row-inset)"),
      `${selector} uses a literal left padding: ${padding}`,
    );
    const padLeft = paddingLeftOf(source, selector);
    assert.equal(padLeft, INSET, `${selector} left padding`);
  }
});

test("a primary row puts its glyph and label on the same two edges as the rail", () => {
  const padLeft = paddingLeftOf(chrome, ".sidebar-primary-action");
  // The conversation rows sit inside the sidebar body, which already carries the
  // 8px inset; the row then adds the rest of the gutter.
  const bodyInset = GUTTER - INSET;
  assert.equal(bodyInset + padLeft, ICON_LEFT_EDGE, "primary row icon left edge");
  assert.equal(bodyInset + padLeft + ICON + GAP, LABEL_LEFT_EDGE, "primary row label left edge");
});

test("one hover pill height across the footer entry and the settings rail", () => {
  assert.equal(ROW_HEIGHT, ROW_BAND, "--ds-sidebar-row-height is the row band");
  assert.equal(declared(chrome, ".sidebar-primary-action", "height"), "var(--ds-sidebar-row-height)");
  assert.equal(declared(overrides, ".footer-settings", "height"), "var(--ds-sidebar-row-height)");
  // The rail uses min-height so a wrapped label can still grow the row.
  assert.equal(declared(settings, ".settings-nav-item", "min-height"), "var(--ds-sidebar-row-height)");
  assert.equal(declared(settings, ".settings-nav-item", "padding").split(/\s+/)[0], "0", "no vertical padding to add to the band");
});

test("the sidebar paints one glyph size, not one per row family", () => {
  assert.equal(ICON, 14, "the sidebar glyph size");
  assert.equal(declared(settings, ".settings-nav-icon", "width"), "var(--ds-sidebar-icon-size)");
  assert.equal(declared(settings, ".settings-nav-icon", "height"), "var(--ds-sidebar-icon-size)");
  // Header controls sit in the same rail, so they read the same token. A literal
  // here is how 15px crept back in on top of a 14px row icon.
  const headerGlyphs = stripComments(chrome).slice(stripComments(chrome).indexOf(".sidebar-header-actions :is(svg"));
  const headerRule = headerGlyphs.slice(0, headerGlyphs.indexOf("}"));
  assert.match(headerRule, /width: var\(--ds-sidebar-icon-size\)/, "header glyph width");
  assert.match(headerRule, /height: var\(--ds-sidebar-icon-size\)/, "header glyph height");
});

test("both rails paint hover and selection from the same two tones", () => {
  // The settings rail and the conversation sidebar sit on the same backdrop
  // (`--ds-bg-under`), so a settings-only hover rung made two columns disagree
  // about the same plate. One pair of tones now governs both.
  assert.equal(declared(settings, ".settings-nav-item:hover", "background"), "var(--ds-bg-hover)");
  assert.equal(declared(settings, ".settings-nav-item.active", "background"), "var(--ds-bg-active)");
  const lightBlock = stripComments(tokens).slice(stripComments(tokens).indexOf(':root[data-theme="light"] {'));
  const body = lightBlock.slice(0, lightBlock.indexOf("\n}"));
  assert.doesNotMatch(body, /--ds-settings-nav-(hover|active)/, "no settings-only tone pair");
  assert.doesNotMatch(stripComments(tokens), /--ds-shell-l-nav-hover-light/, "no settings-only ladder step");
});

test("the shared hover and selection tones stay ordered on the rail", () => {
  const lightBlock = stripComments(tokens).slice(stripComments(tokens).indexOf(':root[data-theme="light"] {'));
  const body = lightBlock.slice(0, lightBlock.indexOf("\n}")) || lightBlock;
  const number = (name) => Number((body.match(new RegExp(`--${name}:\\s*([0-9.]+);`)) || [])[1]);
  const rail = number("ds-shell-l-rail-light");
  const hover = number("ds-shell-l-quiet-light");
  const active = number("ds-shell-l-active-light");
  // The light rail is near-white paper, so row washes sink below it instead of
  // lifting: the selected row is still one step darker than the hover fill.
  assert.ok(rail > hover, `rail ${rail} must be lighter than hover ${hover}`);
  assert.ok(hover > active, `hover ${hover} must be lighter than active ${active}`);
});

