import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../../packages/chat-ui/src/queued-prompts.css", import.meta.url), "utf8");

const rule = (selector) => css.match(new RegExp(`^\\.${selector}\\s*\\{([^}]+)\\}`, "m"))[1];
const px = (value) => Number.parseFloat(value);

test("queue scrollport is a whole number of rows, so no edge parks on a half row", () => {
  const card = rule("composer-queued-prompts");
  const row = rule("composer-queued-prompt");
  const rowHeight = px(row.match(/flex: 0 0 (\d+(?:\.\d+)?)px/)[1]);
  assert.equal(px(row.match(/height: (\d+(?:\.\d+)?)px/)[1]), rowHeight);
  const maxHeight = px(card.match(/max-height: (\d+(?:\.\d+)?)px/)[1]);
  // A remainder here is the reported defect: the last row renders clipped.
  assert.equal(maxHeight % rowHeight, 0, `${maxHeight}px is not a whole number of ${rowHeight}px rows`);
  assert.ok(maxHeight >= rowHeight * 2, "the card must still scroll instead of collapsing");
});

test("queue card edges stay out of layout so the row grid survives display scaling", () => {
  const card = rule("composer-queued-prompts");
  const row = rule("composer-queued-prompt");
  // Chromium snaps a real 1px border to whole device pixels (0.667px at 150%
  // display scaling), which would make the scrollport 170.667px: one device
  // pixel more than five 34px rows, which is what the clipped row came back as.
  assert.match(card, /border: 0;/);
  assert.doesNotMatch(card, /border:\s*1px/);
  assert.match(card, /box-shadow: inset 0 0 0 1px /);
  // Rows keep their separator inside their own fixed height, so the pitch holds.
  assert.match(row, /border-radius: 0;/);
  assert.match(css, /\.composer-queued-prompt \+ \.composer-queued-prompt\s*\{[^}]*border-top:/);
});

test("queue rows are mandatory snap areas and the zero-height end target is not", () => {
  assert.match(rule("composer-queued-prompts"), /scroll-snap-type: y mandatory;/);
  assert.match(rule("composer-queued-prompt"), /scroll-snap-align: start;/);
  // The end drop target is a 1px flex item with a -1px top margin (net zero).
  // Snapping to it would allow a resting offset one pixel off a row boundary.
  assert.doesNotMatch(rule("composer-queued-prompts-drop-end"), /scroll-snap-align/);
});
