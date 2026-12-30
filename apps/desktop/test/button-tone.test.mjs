import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();

// Secondary controls use the neutral surface and primary controls use the accent.
function rule(sheet, selector) {
  const start = sheet.indexOf(selector + " {");
  assert.notEqual(start, -1, `${selector} must exist`);
  const end = sheet.indexOf("}", start);
  return sheet.slice(start, end);
}

test("a secondary button uses a flat opaque surface", () => {
  const block = rule(styles, ".btn-secondary");
  assert.match(block, /background:\s*var\(--ds-bg-elevated-opaque\)/);
  assert.match(block, /box-shadow:\s*none/);
  // Taking a hover/well token as the resting fill is the defect this guards.
  assert.doesNotMatch(block, /background:\s*var\(--ds-tile-hover\)/);
});

test("a secondary button hovers toward the surface, not away from it", () => {
  // `--ds-bg-hover` is the quiet tone; stepping to `--ds-tile-deep` in light
  // moved the fill UP to the card's own tone, so hover looked lighter than rest.
  const block = rule(styles, ".btn-secondary:hover:not(:disabled)");
  assert.match(block, /background:\s*var\(--ds-bg-hover\)/);
  assert.doesNotMatch(block, /box-shadow:\s*(?!none)[^;\s]/);
});

test("the accent tone stays reserved for the primary action", () => {
  const block = rule(styles, ".btn-primary");
  assert.match(block, /background:\s*var\(--ds-accent\)/);
  assert.match(block, /color:\s*var\(--ds-accent-foreground\)/);
});

test("a disabled button is a quiet neutral, never a faded accent", () => {
  // `opacity: .5` on a near-black fill landed on a mid grey that read as a
  // fourth button family. Muting the ink and keeping a quiet fill makes grey
  // mean one thing across the kit.
  const block = rule(styles, ".btn-primary:disabled,\n.btn-secondary:disabled");
  assert.match(block, /color:\s*var\(--ds-text-muted\)/);
  assert.match(block, /opacity:\s*1/);
  // Ghost controls stay transparent and inherit the global disabled opacity.
  assert.doesNotMatch(block, /\.btn-ghost/);
});
