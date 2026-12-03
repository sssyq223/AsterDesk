import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");

function rule(selector) {
  const pattern = new RegExp(`${selector.replaceAll(".", "\\.")}\\s*\\{[^}]*\\}`);
  const match = css.match(pattern);
  assert.ok(match, `missing the ${selector} rule`);
  return match[0];
}

/*
  The worktree chip is a 28px flex row of a glyph and a 12px label. `align-items:
  center` matches the glyph's 13-15px box against the label's line box, but the
  label's *ink* is not that box's centre: with `--leading-body` the 12px text
  sits slightly below the middle of its line box, so the ring read ~1px high
  beside `release-v0.17.1` — the misalignment reported on the broken chip.

  These contracts pin the optical nudge that corrects it, and the two
  neighbouring rules it depends on. Measured ink bands at 12x device scale
  before the nudge: ring 16.92-27.00 (centre 21.96), label 18.42-27.33 on the
  same baseline (centre 22.79).
*/

test("the chip glyph takes the optical nudge the label's ink needs", () => {
  const glyph = rule(".composer-worktree-chip > svg");
  // Icons never compress (the narrow-rail regression), so the nudge must not
  // become a `margin` that participates in the flex line's size.
  assert.match(glyph, /flex:\s*none/);
  assert.match(glyph, /position:\s*relative/, "the nudge must leave the flex line alone");
  assert.match(glyph, /top:\s*1px/, "the glyph needs the 1px optical drop");

  // The nudge only belongs on the chip: the popover rows and the toolbar's
  // other chips centre their glyphs against different text metrics.
  assert.doesNotMatch(css, /\.composer-worktree-popover[^{]*> svg[^{]*\{[^}]*top:\s*1px/);
  assert.doesNotMatch(css, /\.composer-toolbar[^{]*> svg[^{]*\{[^}]*top:\s*1px/);
});

test("the nudge still assumes a real text line box on the label", () => {
  const chip = rule(".composer-worktree-chip");
  assert.match(chip, /align-items:\s*center/);
  assert.match(chip, /height:\s*28px/);
  // `--leading-body` is what pushes the ink below the line box centre, and it
  // is also what keeps descenders from being clipped by `overflow: hidden`.
  // Retuning it would invalidate the nudge above.
  assert.match(rule(".composer-worktree-name"), /line-height:\s*var\(--leading-body\)/);
  assert.match(rule(".composer-worktree-name"), /overflow:\s*hidden/);
});

test("the count stays on the label's baseline, not on the glyph's nudge", () => {
  const more = rule(".composer-worktree-more");
  assert.match(more, /font-variant-numeric:\s*tabular-nums/);
  assert.doesNotMatch(more, /position:\s*relative|translateY|top:\s*-?[0-9.]+px/);
});
