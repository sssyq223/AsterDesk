import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();

// A settings page puts buttons in two places: the toolbar at the top and the
// group header above each list. They are the same control, so they have to read
// as the same control -- same height, same type size, same gap between them.
//
// The skills page is the only one that puts TWO buttons in a group header (import
// a file, import a directory), which is what exposed the drift: the strip ran a
// size down at 26px with no gap, so the pair fused into one wide pill while every
// toolbar button beside it read as a 32px key. And the control height was declared
// on `.agent-capability-toolbar`, which is not an ancestor of the group header, so
// `min-height: var(--agent-capability-control-height)` there resolved to nothing
// and fell back to auto.

function rule(sheet, selector) {
  const start = sheet.indexOf(selector + " {");
  assert.notEqual(start, -1, `${selector} must exist`);
  const end = sheet.indexOf("}", start);
  return sheet.slice(start, end);
}

test("the control height is declared where both button hosts can read it", () => {
  // On the page, not on the toolbar: the group header is a sibling of the
  // toolbar, so a toolbar-scoped token never reaches it.
  assert.match(
    rule(styles, ".agent-capability-page"),
    /--agent-capability-control-height:\s*32px/,
  );
  assert.doesNotMatch(
    rule(styles, ".agent-capability-toolbar"),
    /--agent-capability-control-height:/,
  );
});

test("a group-header button matches a toolbar button", () => {
  const toolbar = rule(styles, ".agent-capability-toolbar-actions > .btn");
  const group = rule(styles, ".agent-capability-group-action > .btn");
  for (const declaration of [
    /min-height:\s*var\(--agent-capability-control-height\)/,
    /padding:\s*5px 11px/,
    /font-size:\s*var\(--text-sm\)/,
  ]) {
    assert.match(toolbar, declaration);
    assert.match(group, declaration);
  }
});

test("two buttons in one group header keep a seam between them", () => {
  // Without a gap the pair has no boundary and reads as one control.
  assert.match(rule(styles, ".agent-capability-group-action"), /gap:\s*8px/);
});
