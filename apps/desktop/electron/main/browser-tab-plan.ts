/**
 * Which work-panel tab an agent navigation lands in.
 *
 * Kept as a pure module with no Electron imports so the rule can be exercised
 * directly: this decision is the whole difference between "the agent browses in
 * one tab" and "every page buries the last one".
 */
export type NavigateTabPlan = {
  /** The tab the page is loaded into, or undefined to open a fresh one. */
  tab: string | undefined;
  /** Whether the renderer must be told to materialize a new tab. */
  announceNewTab: boolean;
};

export function planNavigateTab(input: {
  announce: boolean;
  newTab?: boolean;
  tabId?: string;
  chromeTabId?: string | null;
  agentTabId?: string;
}): NavigateTabPlan {
  const fromAddressBar = input.announce && Boolean(input.tabId?.trim());
  if (fromAddressBar) {
    // The typed URL belongs to the tab the user is already looking at.
    return { tab: input.chromeTabId ?? undefined, announceNewTab: false };
  }
  if (!input.announce) {
    // Renderer-originated previews already own their tab.
    return { tab: input.chromeTabId ?? undefined, announceNewTab: false };
  }
  const agentTab = input.agentTabId;
  if (input.newTab !== true && agentTab) {
    // Reuse: the page loads inside the agent's existing tab, which keeps its
    // identity, its history and the user's other tabs.
    return { tab: agentTab, announceNewTab: false };
  }
  // First navigation, or an explicit new tab: the guest is created unnamed and
  // the renderer adopts it once it names the tab.
  return { tab: undefined, announceNewTab: true };
}
