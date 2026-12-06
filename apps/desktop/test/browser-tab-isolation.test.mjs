import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const paneSource = readFileSync(resolve("electron/main/browser-view.ts"), "utf8");
const hostSource = readFileSync(resolve("electron/main/browser-host.ts"), "utf8");
const closeSource = readFileSync(resolve("electron/main/ipc/plugin-ui-ipc.ts"), "utf8");
const viewTabSource = readFileSync(resolve("src/components/workpanel/PluginViewTab.tsx"), "utf8");

test("each browser tab owns its own guest surface", () => {
  // One shared WebContentsView made every navigation destroy the page the user
  // was already on: opening a page in the background threw away the previous
  // tab's scroll position, form input and running scripts.
  assert.match(paneSource, /private readonly entries = new Map<string, PaneEntry>\(\)/);
  assert.doesNotMatch(
    paneSource,
    /private view: WebContentsView \| null = null/,
    "a single shared view is what loses the previous page",
  );
  assert.match(paneSource, /private createEntry\(\): PaneEntry \{/);
  assert.match(paneSource, /workPanelSurfaces\.create\(\{/);
});

test("switching tabs re-attaches a page instead of reloading it", () => {
  // Re-navigating on tab switch is the second way the page state was lost: the
  // guest was still there but got loaded over.
  assert.match(paneSource, /setTabId\(tabId: string \| undefined, owner\?: WorkPanelGuestOwner\): void \{[\s\S]*?this\.attach\(\);/);
  assert.doesNotMatch(
    paneSource.slice(
      paneSource.indexOf("setTabId(tabId:"),
      paneSource.indexOf("beginPendingTab"),
    ),
    /loadURL|navigateAndWait/,
    "binding a tab must not load anything",
  );
  assert.match(
    hostSource,
    /else if \(location\) \{[\s\S]*?await this\.pane\.navigateAndWait\(file\?\.url \?\? location, roots/,
    "restoring a tab that still holds its page must skip the reload",
  );
});

test("an agent-opened page gets its own guest and is adopted, not reloaded", () => {
  // The agent navigates before the renderer has created the tab, so the guest
  // is unnamed at that point. Adopting it keeps the cost at one load.
  assert.match(hostSource, /this\.pane\.beginPendingTab\(location, owner \?\? undefined, background\)/);
  assert.match(hostSource, /this\.pane\.adoptPending\(nextTab \?\? undefined, next \?\? undefined\)/);
  assert.match(paneSource, /adoptPending\(tabId: string \| undefined, sessionId\?: string\): boolean \{/);
  // A successful target is reused; a failed target must actually retry the load.
  assert.match(paneSource, /this\.load\(entry, target, retryFailedNavigation\)/);
  assert.match(paneSource, /if \(!force && wc\.getURL\(\) === target && !wc\.isLoading\(\)\) return/);
});

test("closing a tab releases its guest", () => {
  // Every live tab is a renderer process. Without a release path a long session
  // would keep every page it ever opened alive until the window closed.
  assert.match(paneSource, /disposeTab\(tabId: string\): void \{/);
  assert.match(paneSource, /entry\.view\.destroy\(\)/);
  assert.match(hostSource, /disposeTab\(tabId: string\): void \{/);
  assert.match(closeSource, /if \(browser && tabId\) browserHost\.disposeTab\(tabId\)/);
  assert.doesNotMatch(viewTabSource, /api\.pluginViewClose\(/);
  assert.match(viewTabSource, /api\.pluginViewSetVisible\(pluginId, viewId, false, sessionId, tabId\)/);
  const store = readFileSync(resolve("src/stores/slices/work-panel-slice.ts"), "utf8");
  assert.match(store, /api\.pluginViewClose\(plugin.pluginId, plugin.viewId, tabId\)/);
  // The eviction cap keeps memory bounded even if a release path is missed.
  assert.match(paneSource, /const MAX_LIVE_TABS = \d+;/);
  assert.match(paneSource, /while \(this\.entries\.size > MAX_LIVE_TABS\)/);
});

test("a background tab cannot overwrite the visible tab's browser state", () => {
  // State pushes are global, so a background load finishing late used to relabel
  // the tab the user was actually looking at.
  assert.match(
    paneSource,
    /if \(this\.activeEntry\(\) === entry\) this\.publish\(\);/,
  );
});
