import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
const composerCss = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");
const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");

/** The narrow-toolbar block, from its threshold to the next unrelated rule. */
function narrowBlock(source) {
  const start = source.indexOf("@container main-pane (max-width: 760px)");
  assert.notEqual(start, -1, "the narrow toolbar must be a main-pane container query");
  const end = source.indexOf(".composer-toolbar .context-inspector-trigger", start);
  return end === -1 ? source.slice(start) : source.slice(start, end);
}

test("narrow composer keeps the action rail on one line when attachments add height", () => {
  const block = narrowBlock(css);
  assert.match(block, /\.composer-toolbar \{ flex-wrap: nowrap;/);
  assert.match(
    block,
    /\.composer-toolbar \.composer-left,[\s\S]*?\.composer-toolbar \.composer-right \{ flex-wrap: nowrap;/,
  );
  assert.match(block, /\.composer-toolbar \.composer-model-thinking-chip \{ width: 100%; min-width: 0;/);
  assert.match(block, /\.composer-toolbar \.composer-model-thinking-level \{ max-width: 48px;/);
  assert.match(composer, /<ComposerToolbar/);
  assert.match(composer, /<ComposerImageAttachments/);
});

test("only the smallest composer flattens groups for evenly spaced actions", () => {
  assert.doesNotMatch(narrowBlock(css), /display:\s*contents/);
  const start = css.indexOf("@container main-pane (max-width: 520px)");
  assert.ok(start >= 0);
  assert.match(css.slice(start),
    /\.composer-toolbar \.composer-left,[\s\S]*?\.composer-toolbar \.composer-right \{ display: contents; \}/);
});

test("narrow composer never declares flex on the flattened groups", () => {
  // `display: contents` removes the box, so `flex` and `justify-content` on the
  // groups are dead declarations. A stray `flex: 1 1 auto` on the right group is
  // what left the icons packed on the left while all the free space collected on
  // the right.
  const block = narrowBlock(css);
  assert.doesNotMatch(
    block,
    /\.composer-toolbar \.composer-right \{[^}]*flex: 1 1 auto/,
    ".composer-right must not claim flex space it cannot use",
  );
  assert.doesNotMatch(
    block,
    /\.composer-toolbar \.composer-right \{[^}]*justify-content:/,
    ".composer-right is not a flex container once flattened",
  );
  assert.doesNotMatch(
    block,
    /\.composer-toolbar \.composer-left \{[^}]*flex: 0 0 auto/,
    ".composer-left must not size a box that does not exist",
  );
});

test("the narrow threshold matches between the toolbar files", () => {
  // Two rule sets drive this toolbar. When their thresholds differ, the widths
  // between them render a half-flattened rail.
  const menus = css.match(/@container main-pane \(max-width: (\d+)px\)/g) ?? [];
  const base = composerCss.match(/@container main-pane \(max-width: (\d+)px\)/g) ?? [];
  assert.ok(menus.length > 0, "composer-menus.css must define the narrow toolbar");
  assert.equal(menus[0], base[0], "layout thresholds must match");
  assert.deepEqual(menus, ["@container main-pane (max-width: 760px)", "@container main-pane (max-width: 520px)"]);
});
