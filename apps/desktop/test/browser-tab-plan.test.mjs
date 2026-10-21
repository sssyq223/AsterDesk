import assert from "node:assert/strict";
import test from "node:test";
import { planNavigateTab } from "../electron/main/browser-tab-plan.ts";

test("the agent browses in one tab instead of one tab per URL", () => {
  // Opening a tab per navigation buried the user's own pages: by the fifth page
  // the tab strip was all agent tabs. A browsing session is a run of pages in
  // one place.
  const first = planNavigateTab({ announce: true });
  assert.deepEqual(first, { tab: undefined, announceNewTab: true });

  // After the renderer adopts and names the tab, every later navigation reuses
  // it - including when other tabs exist.
  let agentTabId = "plugin:browser:agent";
  let opened = 1;
  for (const _url of ["a", "b", "c", "d"]) {
    const plan = planNavigateTab({ announce: true, agentTabId, chromeTabId: "user" });
    assert.equal(plan.tab, agentTabId);
    assert.equal(plan.announceNewTab, false);
    if (plan.announceNewTab) opened += 1;
  }
  assert.equal(opened, 1, "a four-page session must stay one tab");
});

test("the agent never navigates inside the tab the user is watching", () => {
  // Reuse must be scoped to the agent's own tab. Landing in the user's tab would
  // replace their page with the agent's.
  const plan = planNavigateTab({
    announce: true,
    agentTabId: "plugin:browser:agent",
    chromeTabId: "user-tab",
  });
  assert.equal(plan.tab, "plugin:browser:agent");
});

test("an explicit newTab still opens a separate page", () => {
  // Some steps need the previous page to stay on screen.
  const plan = planNavigateTab({
    announce: true,
    agentTabId: "plugin:browser:agent",
    newTab: true,
  });
  assert.deepEqual(plan, { tab: undefined, announceNewTab: true });
});

test("an address-bar navigation belongs to the tab on screen", () => {
  // The user typing a URL must not be redirected into the agent's tab.
  const plan = planNavigateTab({
    announce: true,
    tabId: "user-tab",
    chromeTabId: "user-tab",
    agentTabId: "plugin:browser:agent",
  });
  assert.deepEqual(plan, { tab: "user-tab", announceNewTab: false });
});

test("a renderer-opened preview keeps its own tab", () => {
  const plan = planNavigateTab({
    announce: false,
    chromeTabId: "preview-tab",
    agentTabId: "plugin:browser:agent",
  });
  assert.deepEqual(plan, { tab: "preview-tab", announceNewTab: false });
});
