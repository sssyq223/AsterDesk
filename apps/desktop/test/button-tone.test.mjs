import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();

// The kit offers a button three tones, and each one has to mean something a
// reader can name without hovering: the accent for the action a view is for, a
// raised neutral for every other pressable key, and transparency for a control
// that is only text. Grey is not a fourth tone -- it means unavailable.
//
// The rule is geometric rather than aesthetic. A control that sits ON a surface
// has to step off it in the direction that surface allows: keys go up, wells go
// down. Secondary buttons used to take `--ds-tile-hover` as their resting fill,
// which is a pressed/well token. In light that value (L .958) is BELOW the card
// it sits on (L .9821), so the button read as a recess punched into the card,
// and its hover stepped the other way (up to `--ds-tile-deep`, also .9821). Dark
// inverted the same token -- 6% white over a dark page reads raised -- so one
// token meant "hole" in one theme and "key" in the other. Fields keep it: an
// input is a well you type into.

function rule(sheet, selector) {
  const start = sheet.indexOf(selector + " {");
  assert.notEqual(start, -1, `${selector} must exist`);
  const end = sheet.indexOf("}", start);
  return sheet.slice(start, end);
}

test("a secondary button is a raised key, not a well", () => {
  const block = rule(styles, ".btn-secondary");
  assert.match(block, /background:\s*var\(--ds-raised\)/);
  assert.match(block, /box-shadow:\s*var\(--ds-raised-shadow\)/);
  // Taking a hover/well token as the resting fill is the defect this guards.
  assert.doesNotMatch(block, /background:\s*var\(--ds-tile-hover\)/);
});

test("a secondary button hovers toward the surface, not away from it", () => {
  // `--ds-bg-hover` is the quiet tone; stepping to `--ds-tile-deep` in light
  // moved the fill UP to the card's own tone, so hover looked lighter than rest.
  const block = rule(styles, ".btn-secondary:hover:not(:disabled)");
  assert.match(block, /background:\s*var\(--ds-bg-hover\)/);
  // The key loses its lift while pressed/hovered rather than gaining a second
  // shadow, so the pair still reads as one control.
  assert.match(block, /box-shadow:\s*none/);
});

test("the accent tone stays reserved for the primary action", () => {
  const block = rule(styles, ".btn-primary");
  assert.match(block, /background:\s*var\(--ds-accent\)/);
  assert.match(block, /color:\s*var\(--ds-bg-primary\)/);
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
