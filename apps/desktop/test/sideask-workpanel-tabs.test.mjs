import assert from "node:assert/strict";
import test from "node:test";
import { openWorkPanelTabState, closeWorkPanelTabState, activateWorkPanelTabState, toolWorkPanelTab, sanitizeWorkPanelTabsState, switchWorkPanelContextState } from "../src/lib/work-panel-tabs.ts";

test("SideAsk shares the work panel, survives tab switches, and closes without removing other tabs", () => {
  const sideask = { id: "sideask", kind: "sideask" };
  let state = openWorkPanelTabState({ tabs: [], activeTabId: null }, sideask);
  assert.equal(state.activeTabId, "sideask");
  state = openWorkPanelTabState(state, toolWorkPanelTab("review"));
  state = activateWorkPanelTabState(state, "sideask");
  assert.equal(state.activeTabId, "sideask");
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(sanitizeWorkPanelTabsState(state), state);
  assert.equal(openWorkPanelTabState(state, sideask).tabs.length, 2);
  const switched = switchWorkPanelContextState({}, "parent", { open: true, ...state }, "other");
  assert.equal(switched.visible.tabs.some((tab) => tab.kind === "sideask"), false);
  const restored = switchWorkPanelContextState(switched.contexts, "other", switched.visible, "parent");
  assert.equal(restored.visible.activeTabId, "sideask");
  assert.equal(closeWorkPanelTabState(state, "sideask").tabs.some((tab) => tab.kind === "review"), true);
});
