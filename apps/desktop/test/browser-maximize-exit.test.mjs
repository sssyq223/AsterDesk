import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { guestBounds } = await import("../src/lib/guest-bounds.ts");

const rect = { x: 0, y: 46, width: 800, height: 600 };

test("an un-maximized dock passes the measured rect through unchanged", () => {
  assert.deepEqual(guestBounds({ rect, chromeHeight: 0 }), {
    x: 0,
    y: 46,
    width: 800,
    height: 600,
  });
});

test("a maximized dock pulls the guest below the overlapping chrome row", () => {
  // 46px is --ds-toolbar-height, the height of the floating window chrome row.
  // The guest must start below it so restore/collapse stay clickable: a native
  // view composites above the DOM, so z-index cannot rescue those controls.
  assert.deepEqual(guestBounds({ rect, chromeHeight: 46 }), {
    x: 0,
    y: 92,
    width: 800,
    height: 554,
  });
});

test("the guest keeps clear of the dock's resize handle", () => {
  // `.work-panel-resize` straddles the dock's leading edge at `left: -5px`, so
  // half of its 10px band sits inside the panel. A guest flush with that edge is
  // composited on top of the handle and the splitter goes inert: no hover, no
  // drag. The inset reclaims exactly that overlap.
  assert.deepEqual(guestBounds({ rect, chromeHeight: 0, leadingInset: 5 }), {
    x: 5,
    y: 46,
    width: 795,
    height: 600,
  });
});

test("the leading inset never collapses the guest or goes negative", () => {
  const bounds = guestBounds({
    rect: { x: 0, y: 0, width: 4, height: 300 },
    chromeHeight: 0,
    leadingInset: 10,
  });
  assert.equal(bounds.width, 0);
  assert.ok(bounds.width >= 0);

  const absurd = guestBounds({ rect, chromeHeight: 0, leadingInset: -20 });
  assert.equal(absurd.x, 0);
  assert.equal(absurd.width, 800);
});

test("the guest never reports a negative height", () => {
  // A short surface in a maximized dock is degenerate, but the main process
  // rejects a negative height and the panel would be a blank rectangle.
  const bounds = guestBounds({
    rect: { x: 0, y: 0, width: 400, height: 20 },
    chromeHeight: 46,
  });
  assert.equal(bounds.height, 0);
  assert.equal(bounds.y, 46);
  assert.ok(bounds.height >= 0);
});

test("nonsense chrome heights are treated as no inset", () => {
  for (const chromeHeight of [Number.NaN, -30, Number.POSITIVE_INFINITY]) {
    const bounds = guestBounds({ rect, chromeHeight });
    assert.ok(bounds.height >= 0, `height must stay non-negative for ${chromeHeight}`);
    if (Number.isFinite(chromeHeight) && chromeHeight < 0) {
      assert.equal(bounds.y, rect.y, "a negative inset must not move the guest up");
    }
  }
});

test("restore stays rendered for a browser tab while maximized", () => {
  const source = readFileSync(
    new URL("../src/components/workpanel/WorkPanel.tsx", import.meta.url),
    "utf8",
  );
  // The header used to hide the maximize/restore button whenever a browser tab
  // was active, which left a full-screen web page with no visible way out.
  assert.match(source, /\{!browserTabActive \|\| maximized \? \(/);
  // Escape is the keyboard twin of that button.
  assert.match(source, /event\.key !== "Escape"/);
  assert.match(source, /if \(tabReorderState\.current\) return;/);
});

test("the guest view is inset only while the dock is maximized", () => {
  const source = readFileSync(
    new URL("../src/components/workpanel/PluginViewTab.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /\.app-shell\[data-work-panel-maximized\]/);
  assert.match(source, /guestBounds\(/);
  const shell = readFileSync(
    new URL("../src/features/app/AppShell.tsx", import.meta.url),
    "utf8",
  );
  assert.match(shell, /"data-work-panel-maximized": "true"/);
});
