import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");
const toolbar = readFileSync(
  new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
  "utf8",
);

test("composer actions share one theme hover without changing geometry or focus", () => {
  // One wash for the whole band, and it is the shared theme hover step rather
  // than a local neutral mix: under a seeded theme the titlebar's window
  // controls paint `--ds-bg-hover`, and a hard-coded `color-mix` here put the
  // toolbar's controls on a different surface from the controls beside them.
  assert.match(css, /--composer-control-hover:\s*var\(--ds-bg-hover\)/);
  const rule = css.match(/\.composer-toolbar :is\(([\s\S]*?)\):not\(:disabled\):hover\s*\{([^}]+)\}/);
  assert.ok(rule);
  for (const selector of [
    ".composer-permission .mode-chip",
    ".composer-model-thinking-chip",
    ".context-inspector-trigger",
    ".composer-enhance-btn",
  ]) {
    assert.ok(rule[1].includes(selector), selector);
  }
  // The attachment control paints its own disc inside the glyph viewBox and
  // must not also get a background box behind it.
  assert.ok(!rule[1].includes(".composer-plus"), ".composer-plus paints its own disc");
  assert.equal(rule[2].trim(), "background: var(--composer-control-hover) !important;");
  assert.doesNotMatch(rule[1], /send-btn|stop-btn|focus/);
});

test("the attachment control is a circular hit area, not a pill", () => {
  const rule = css.match(/\.composer-plus \.icon-btn\.icon-btn-square\s*\{([^}]+)\}/);
  assert.ok(rule, "the attachment control rule is missing");
  assert.match(rule[1], /border-radius:\s*var\(--radius-round\)/);
  assert.doesNotMatch(rule[1], /border-radius:\s*0\b/);
  // A circle needs equal width and height; inheriting the 28px control height
  // is what made it read as an ellipse.
  assert.match(rule[1], /width:\s*20px/);
  assert.match(rule[1], /height:\s*20px/);
  assert.match(rule[1], /margin-left:\s*4px/);
});

test("the attachment disc and its plus come from one SVG so they stay concentric", () => {
  // Chromium snaps box backgrounds to whole device pixels but leaves SVG
  // content unsnapped, so a CSS background disc always sat up to half a pixel
  // off the glyph. One viewBox for both removes the mismatch by construction.
  const svg = toolbar.match(/<svg[\s\S]*?composer-plus-glyph[\s\S]*?<\/svg>/);
  assert.ok(svg, "the plus glyph SVG is missing");
  assert.match(svg[0], /viewBox="0 0 20 20"/);
  assert.match(svg[0], /<circle className="composer-plus-disc" cx="10" cy="10" r="10" \/>/);
  // Both strokes are centred on the same 10,10 in that 20-unit box.
  assert.match(svg[0], /d="M10 5\.75V14\.25M5\.75 10H14\.25"/);
  assert.doesNotMatch(toolbar, /<IconPlus /);

  // `.composer-toolbar .icon-btn > svg` pins toolbar icons to 15px, which would
  // rescale this 20-unit viewBox and shrink the plus with it.
  assert.match(
    css,
    /\.composer-plus \.icon-btn > \.composer-plus-glyph \{[^}]*width: 20px;[^}]*height: 20px;/,
  );

  // The shared toolbar hover must not paint a snapped box behind the disc.
  assert.match(
    css,
    /\.composer-toolbar \.composer-plus \.icon-btn\.icon-btn-square\[data-ui-tooltip\]:not\(:disabled\):hover,[\s\S]*?background: transparent !important;/,
  );
  assert.match(
    css,
    /\.composer-plus \.icon-btn:not\(:disabled\):hover \.composer-plus-disc[\s\S]*?fill: var\(--composer-control-hover\);/,
  );
});
