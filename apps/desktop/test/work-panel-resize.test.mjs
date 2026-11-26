import assert from "node:assert/strict";
import test from "node:test";
import {
  WORK_PANEL_CHAT_MAX_WIDTH,
  WORK_PANEL_CHAT_MIN_WIDTH,
  MAIN_PANE_MIN_WIDTH,
  MAIN_PANE_REOPEN_TARGET_WIDTH,
  WORK_PANEL_DEFAULT_WIDTH,
  WORK_PANEL_MIN_WIDTH,
  SUBAGENT_PANEL_MAX_WIDTH,
  sidebarReopenFitsDock,
  shouldCollapseWorkPanel,
  clampWorkPanelChatWidth,
  clampWorkPanelWidth,
  committedWorkPanelChatWidth,
  parseWorkPanelChatWidth,
  workPanelLayout,
  workPanelResetWidth,
  workPanelWidthBounds,
  workPanelChatWidthFromPointer,
  workPanelWidthForSidebarReopen,
} from "../src/lib/work-panel-resize.ts";

test("only delegated conversations opt into the readable dock width cap", () => {
  const budget = {
    containerWidth: 2560,
    sidebarWidth: 275,
    sidebarCollapsed: false,
    requestedPanelWidth: 1900,
  };
  const capped = workPanelLayout({ ...budget, panelMaxWidth: SUBAGENT_PANEL_MAX_WIDTH });
  assert.equal(capped.panelWidth, 800);
  assert.equal(capped.maxPanelWidth, 800);
  assert.equal(capped.mainWidth, 1485);
  assert.equal(capped.shouldCollapseSidebar, false);
  assert.equal(workPanelWidthBounds(capped.maxPanelWidth).maximum, 800);

  // Switching to a browser/file/image view restores the ordinary width budget.
  const preview = workPanelLayout(budget);
  assert.equal(preview.panelWidth, 1835);
  assert.equal(preview.maxPanelWidth, 1835);
  assert.equal(workPanelLayout({ ...budget, requestedPanelWidth: 560,
    panelMaxWidth: SUBAGENT_PANEL_MAX_WIDTH }).panelWidth, 560);
  const narrow = workPanelLayout({ ...budget, containerWidth: 1100,
    panelMaxWidth: SUBAGENT_PANEL_MAX_WIDTH });
  assert.equal(narrow.panelWidth, 375);
  assert.equal(narrow.mainWidth, MAIN_PANE_MIN_WIDTH);
});
test("the three-column budget protects MainChat and collapses the sidebar at the threshold", () => {
  assert.equal(MAIN_PANE_MIN_WIDTH, 450);
  assert.equal(MAIN_PANE_REOPEN_TARGET_WIDTH, 460);
  const layout = workPanelLayout({
    containerWidth: 1040,
    sidebarWidth: 275,
    sidebarCollapsed: false,
    requestedPanelWidth: 720,
  });

  assert.equal(layout.maxPanelWidth, 315);
  assert.equal(layout.panelWidth, 315);
  assert.equal(layout.mainWidth, MAIN_PANE_MIN_WIDTH);
  assert.equal(layout.shouldCollapseSidebar, true);
});

test("the expanded sidebar collapses as soon as MainChat reaches 450px", () => {
  const justAbove = workPanelLayout({
    containerWidth: 1200,
    sidebarWidth: 275,
    sidebarCollapsed: false,
    requestedPanelWidth: 474,
  });
  const atFloor = workPanelLayout({
    containerWidth: 1200,
    sidebarWidth: 275,
    sidebarCollapsed: false,
    requestedPanelWidth: 475,
  });

  assert.equal(justAbove.mainWidth, 451);
  assert.equal(justAbove.shouldCollapseSidebar, false);
  assert.equal(atFloor.mainWidth, MAIN_PANE_MIN_WIDTH);
  assert.equal(atFloor.shouldCollapseSidebar, true);
});

test("a collapsed sidebar exposes the full dynamic right-column budget", () => {
  const layout = workPanelLayout({
    containerWidth: 1040,
    sidebarWidth: 275,
    sidebarCollapsed: true,
    requestedPanelWidth: 720,
  });

  assert.equal(layout.maxPanelWidth, 590);
  assert.equal(layout.panelWidth, 590);
  assert.equal(layout.mainWidth, MAIN_PANE_MIN_WIDTH);
  assert.equal(layout.shouldCollapseSidebar, false);
});

test("sidebar reopen never squeezes the dock below its default width", () => {
  // The dock's default open width is the floor it keeps while the sidebar takes
  // pixels back. It may fund the sidebar down to that floor and no further: the
  // 85px sliver the old give-back produced was not a usable column.
  assert.equal(
    workPanelWidthForSidebarReopen({
      containerWidth: 1040,
      sidebarWidth: 275,
      currentPanelWidth: 600,
    }),
    // The caller closes the dock in this undersized shell. Its remembered
    // width must still be usable when opened again.
    WORK_PANEL_MIN_WIDTH,
  );
  assert.equal(
    workPanelWidthForSidebarReopen({
      containerWidth: 1040,
      sidebarWidth: 520,
      currentPanelWidth: 360,
    }),
    WORK_PANEL_MIN_WIDTH,
  );
  // A wide window keeps the dock at its 360px default and lets chat yield the
  // sidebar width instead. The old expectation here (85) crushed the dock.
  assert.equal(
    workPanelWidthForSidebarReopen({
      containerWidth: 2000,
      sidebarWidth: 275,
      currentPanelWidth: 360,
    }),
    WORK_PANEL_DEFAULT_WIDTH,
  );
  // Preservation still applies whenever the give-back lands at or above the
  // floor, so a wide dock still funds the sidebar out of its own pixels.
  assert.equal(
    workPanelWidthForSidebarReopen({
      containerWidth: 2000,
      sidebarWidth: 275,
      currentPanelWidth: 800,
    }),
    525,
  );
});

test("the three columns share one combined floor", () => {
  // sidebar + transcript floor + dock floor is the smallest shell that can hold
  // all three. Below it the dock must give way entirely instead of being shaved
  // into a sliver that shows nothing and cannot be dragged back.
  const fits = ({ containerWidth, sidebarWidth }) =>
    sidebarReopenFitsDock({ containerWidth, sidebarWidth });
  const needed = MAIN_PANE_MIN_WIDTH + WORK_PANEL_DEFAULT_WIDTH;
  // 450 + 360 = 810 of shell besides the sidebar itself.
  assert.equal(needed, 810);
  assert.equal(fits({ containerWidth: 275 + 810, sidebarWidth: 275 }), true);
  assert.equal(fits({ containerWidth: 275 + 810 - 1, sidebarWidth: 275 }), false);
  assert.equal(fits({ containerWidth: 1040, sidebarWidth: 275 }), false);
  // 1040 - 220 - 360 = 460, which still clears chat's 450 floor, so a narrower
  // sidebar can keep all three columns in the same window.
  assert.equal(fits({ containerWidth: 1030, sidebarWidth: 220 }), true);
  // One pixel narrower and chat drops below its floor, so the dock gives way.
  assert.equal(fits({ containerWidth: 1029, sidebarWidth: 220 }), false);
  // Wider sidebars need correspondingly wider shells.
  assert.equal(fits({ containerWidth: 1600, sidebarWidth: 520 }), true);
  assert.equal(fits({ containerWidth: 1320, sidebarWidth: 520 }), false);
});

test("old undersized preferences recover to the shared usable minimum", () => {
  for (const width of [0, 1, 120, 359]) {
    assert.equal(clampWorkPanelWidth(width), WORK_PANEL_MIN_WIDTH);
    assert.equal(workPanelWidthForSidebarReopen({
      containerWidth: 1040, sidebarWidth: 800, currentPanelWidth: width,
    }), WORK_PANEL_MIN_WIDTH);
  }
});

test("a wide window lets the panel grow past the old fixed cap", () => {
  // Regression guard: the panel maximum is the live budget, so a 1600px shell
  // must allow 875px (1600 - 275 sidebar - 450 floor) rather than stopping at
  // a fixed 720px cap.
  const wide = workPanelLayout({
    containerWidth: 1600,
    sidebarWidth: 275,
    sidebarCollapsed: false,
    requestedPanelWidth: 1200,
  });
  assert.equal(wide.maxPanelWidth, 875);
  assert.equal(wide.panelWidth, 875);
  assert.equal(wide.mainWidth, MAIN_PANE_MIN_WIDTH);
  assert.equal(wide.shouldCollapseSidebar, true);

  // The same window with the sidebar already yielded spends its width on the
  // panel down to the floor.
  const yielded = workPanelLayout({
    containerWidth: 1600,
    sidebarWidth: 275,
    sidebarCollapsed: true,
    requestedPanelWidth: 1500,
  });
  assert.equal(yielded.maxPanelWidth, 1150);
  assert.equal(yielded.panelWidth, 1150);
  assert.equal(yielded.mainWidth, MAIN_PANE_MIN_WIDTH);
});

test("preview mode gives the panel the whole client area beside the sidebar", () => {
  const expanded = workPanelLayout({
    containerWidth: 1200,
    sidebarWidth: 275,
    sidebarCollapsed: false,
    requestedPanelWidth: 500,
    maximized: true,
  });
  assert.equal(expanded.panelWidth, 925);
  assert.equal(expanded.maxPanelWidth, 925);
  assert.equal(expanded.mainWidth, 0);
  assert.equal(expanded.shouldCollapseSidebar, false);

  const collapsed = workPanelLayout({
    containerWidth: 1200,
    sidebarWidth: 275,
    sidebarCollapsed: true,
    requestedPanelWidth: 500,
    maximized: true,
  });
  assert.equal(collapsed.panelWidth, 1200);
  assert.equal(collapsed.mainWidth, 0);
});

test("clamps the work panel to its minimum without a fixed upper bound", () => {
  assert.equal(clampWorkPanelWidth(900), 900);
  assert.equal(clampWorkPanelWidth(500), 500);
  assert.equal(clampWorkPanelWidth(200), WORK_PANEL_MIN_WIDTH);
});

test("clamps the conversation area to its bounded native resize range", () => {
  assert.equal(clampWorkPanelChatWidth(900), WORK_PANEL_CHAT_MIN_WIDTH);
  assert.equal(clampWorkPanelChatWidth(1200), 1200);
  assert.equal(clampWorkPanelChatWidth(20000), WORK_PANEL_CHAT_MAX_WIDTH);
});

test("anchors inner-divider resizing to the conversation width at gesture start", () => {
  const gesture = { startClientX: 800, startWidth: 1200 };

  assert.equal(workPanelChatWidthFromPointer(gesture, 800), 1200);
  assert.equal(workPanelChatWidthFromPointer(gesture, 880), 1280);
  assert.equal(workPanelChatWidthFromPointer(gesture, 720), 1120);
});

test("inner-divider resizing respects the conversation limits", () => {
  assert.equal(
    workPanelChatWidthFromPointer(
      { startClientX: 800, startWidth: WORK_PANEL_CHAT_MIN_WIDTH },
      300,
    ),
    WORK_PANEL_CHAT_MIN_WIDTH,
  );
  assert.equal(
    workPanelChatWidthFromPointer(
      { startClientX: 800, startWidth: WORK_PANEL_CHAT_MAX_WIDTH },
      1300,
    ),
    WORK_PANEL_CHAT_MAX_WIDTH,
  );
});

test("commits only a changed conversation preview after a completed gesture", () => {
  const gesture = { startClientX: 800, startWidth: WORK_PANEL_DEFAULT_WIDTH + 920 };

  assert.equal(
    committedWorkPanelChatWidth(gesture, gesture.startWidth, true),
    null,
  );
  assert.equal(committedWorkPanelChatWidth(gesture, 1400, false), null);
  assert.equal(committedWorkPanelChatWidth(gesture, 1400, true), 1400);
});

test("accepts only bounded integer conversation widths over IPC", () => {
  assert.equal(parseWorkPanelChatWidth({ width: 1040 }), 1040);
  assert.equal(parseWorkPanelChatWidth({ width: 10000 }), 10000);
  assert.equal(parseWorkPanelChatWidth({ width: 1039 }), null);
  assert.equal(parseWorkPanelChatWidth({ width: 10000.5 }), null);
  assert.equal(parseWorkPanelChatWidth({ width: "1200" }), null);
  assert.equal(parseWorkPanelChatWidth(null), null);
});

test("reset and resize bounds share the usable minimum even when the dock must close", () => {
  assert.equal(workPanelResetWidth(), WORK_PANEL_MIN_WIDTH);
  for (const budget of [0, 120, 300, 360, 800]) {
    const bounds = workPanelWidthBounds(budget);
    assert.equal(bounds.minimum, WORK_PANEL_MIN_WIDTH);
    assert.equal(bounds.maximum, Math.max(WORK_PANEL_MIN_WIDTH, budget));
    assert.equal(shouldCollapseWorkPanel(budget), budget < WORK_PANEL_MIN_WIDTH);
  }
});

test("manual shrinking closes below the same 360px floor used for sidebar reopening", () => {
  assert.equal(WORK_PANEL_MIN_WIDTH, 360);
  assert.equal(WORK_PANEL_DEFAULT_WIDTH, WORK_PANEL_MIN_WIDTH);
  for (const width of [800, 361, 360]) assert.equal(shouldCollapseWorkPanel(width), false);
  for (const width of [359.9, 359, 120, 1, 0, -200]) {
    assert.equal(shouldCollapseWorkPanel(width), true);
  }
  // Test raw pointer widths: clamping first would lose the collapse gesture.
  const startWidth = 600;
  const pressX = 900;
  assert.equal(shouldCollapseWorkPanel(startWidth + pressX - 1140), false);
  assert.equal(shouldCollapseWorkPanel(startWidth + pressX - 1141), true);
  assert.equal(sidebarReopenFitsDock({containerWidth: 1085, sidebarWidth: 275}), true);
  assert.equal(sidebarReopenFitsDock({containerWidth: 1084, sidebarWidth: 275}), false);
});
