// The tab strip needs enough room to expose useful context beside the fixed
// Windows/Linux titlebar reservation. The visible floor and reopen default
// share one usable width; narrower resize requests dismiss the dock.
export const WORK_PANEL_MIN_WIDTH = 360;
export const WORK_PANEL_DEFAULT_WIDTH = WORK_PANEL_MIN_WIDTH;
// Delegated conversations keep readable line lengths while other previews can
// use the full space available beside MainChat.
export const SUBAGENT_PANEL_MAX_WIDTH = 800;
export const WORK_PANEL_CHAT_MIN_WIDTH = 1040;
export const WORK_PANEL_CHAT_MAX_WIDTH = 10000;
/**
 * Hard MainChat floor for the in-flow three-column shell. The work panel may
 * never take width below it, and the expanded sidebar yields first. The value
 * is derived from the composer toolbar's unfolded row (plus button, mode and
 * permission chips, model/thinking chip, enhance and send buttons) plus its
 * margins: below this width the composer would fold, so it replaces the 515px
 * composer reservation of ADR 0226.
 */
export const MAIN_PANE_MIN_WIDTH = 450;
export const MAIN_PANE_REOPEN_TARGET_WIDTH = MAIN_PANE_MIN_WIDTH + 10;
/** Test the raw requested width before clamping, so shrinking can dismiss the dock. */
export function shouldCollapseWorkPanel(width: number) {
  return width < WORK_PANEL_MIN_WIDTH;
}

export type WorkPanelChatResizeGesture = {
  startClientX: number;
  startWidth: number;
};

/**
 * Lower bound for the work-panel width. There is deliberately no matching
 * constant upper bound: the panel's maximum is the live three-column budget, so
 * a wide window can spend client width on the panel down to the MainChat floor
 * instead of stopping at a fixed pixel cap.
 */
export function clampWorkPanelWidth(width: number) {
  return Math.max(WORK_PANEL_MIN_WIDTH, width);
}

/** Bounds for an open dock. An insufficient live budget closes it separately. */
export function workPanelWidthBounds(maxPanelWidth: number) {
  return {
    minimum: WORK_PANEL_MIN_WIDTH,
    maximum: Math.max(WORK_PANEL_MIN_WIDTH, maxPanelWidth),
  };
}

export function workPanelResetWidth() {
  return WORK_PANEL_DEFAULT_WIDTH;
}

export type WorkPanelLayout = {
  mainWidth: number;
  panelWidth: number;
  maxPanelWidth: number;
  shouldCollapseSidebar: boolean;
};

/**
 * Shared three-column budget. The shell is a fixed-width client area, so the
 * only way to satisfy the MainChat floor is to cap the panel and, at the
 * threshold, collapse the sidebar. The cap is the client width itself: a wide
 * window lets the panel keep growing until MainChat reaches its floor.
 */
export function workPanelLayout({
  containerWidth,
  sidebarWidth,
  sidebarCollapsed,
  requestedPanelWidth,
  maximized = false,
  panelMaxWidth = Number.POSITIVE_INFINITY,
}: {
  containerWidth: number;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  requestedPanelWidth: number;
  maximized?: boolean;
  panelMaxWidth?: number;
}): WorkPanelLayout {
  const width = Math.max(0, Math.round(containerWidth));
  const leftWidth = sidebarCollapsed ? 0 : Math.max(0, Math.round(sidebarWidth));
  // Maximized preview: MainChat is not rendered at all, so the panel takes the
  // whole client area beside the sidebar and the MainChat floor does not apply.
  if (maximized) {
    const fullWidth = Math.max(0, width - leftWidth);
    return {
      mainWidth: 0,
      panelWidth: fullWidth,
      maxPanelWidth: fullWidth,
      shouldCollapseSidebar: false,
    };
  }
  const requested = Math.min(clampWorkPanelWidth(requestedPanelWidth), panelMaxWidth);
  const maxPanelWidth = Math.max(
    0,
    Math.min(width - leftWidth - MAIN_PANE_MIN_WIDTH, panelMaxWidth),
  );
  const panelWidth = Math.min(requested, maxPanelWidth);
  return {
    mainWidth: Math.max(0, width - leftWidth - panelWidth),
    panelWidth,
    maxPanelWidth,
    shouldCollapseSidebar:
      !sidebarCollapsed &&
      width - leftWidth - requested <= MAIN_PANE_MIN_WIDTH,
  };
}

/**
 * Computes the right-column width used while manually reopening the sidebar.
 * The sidebar is collapsed when this runs, so the work panel is currently
 * spanning the pixels the sidebar is about to reclaim. Preserving chat
 * therefore means giving those pixels back from the panel first, not from
 * MainChat — but only while the dock stays a usable column. Squeezing it into a
 * sliver is worse than letting the transcript give the width up.
 */
export function workPanelWidthForSidebarReopen({
  containerWidth,
  sidebarWidth,
  currentPanelWidth,
}: {
  containerWidth: number;
  sidebarWidth: number;
  currentPanelWidth: number;
}) {
  const width = Math.max(0, Math.round(containerWidth));
  const leftWidth = Math.max(0, Math.round(sidebarWidth));
  const panelWidth = clampWorkPanelWidth(currentPanelWidth);
  const panelFloor = WORK_PANEL_MIN_WIDTH;
  // Collapsing handed the sidebar's pixels to this panel, so chat right now is
  // everything the panel does not hold. Reopening is seamless only when the
  // panel gives back exactly the returning sidebar width and MainChat keeps
  // every pixel it already had, while the dock stays at or above its floor.
  const currentMainWidth = width - panelWidth;
  const givesBack = panelWidth - leftWidth;
  if (currentMainWidth >= MAIN_PANE_MIN_WIDTH && givesBack >= panelFloor) {
    return givesBack;
  }
  // The caller closes the dock when all three columns do not fit. Keep its
  // remembered width usable instead of encoding that closed state as a sliver.
  const remainingAfterSidebar = width - leftWidth;
  return Math.max(
    panelFloor,
    Math.min(panelWidth, remainingAfterSidebar - MAIN_PANE_REOPEN_TARGET_WIDTH),
  );
}

/**
 * Whether the sidebar, the transcript and a usable dock all fit at once.
 *
 * The three columns have a combined floor: sidebar + `MAIN_PANE_MIN_WIDTH` +
 * `WORK_PANEL_DEFAULT_WIDTH`. When a window cannot hold all three, reopening the
 * sidebar must close the dock rather than shave either column down to a sliver —
 * a squeezed dock is worse than no dock, because it neither shows content nor
 * behaves like a column the user can resize back.
 */
export function sidebarReopenFitsDock({
  containerWidth,
  sidebarWidth,
}: {
  containerWidth: number;
  sidebarWidth: number;
}): boolean {
  const width = Math.max(0, Math.round(containerWidth));
  const leftWidth = Math.max(0, Math.round(sidebarWidth));
  return width - leftWidth - WORK_PANEL_DEFAULT_WIDTH >= MAIN_PANE_MIN_WIDTH;
}

/** Spend sidebar toggle space on the work panel, preserving measured chat width. */
export function workPanelWidthForSidebarToggle({
  containerWidth,
  sidebarWidth,
  mainWidth,
  collapsed,
}: {
  containerWidth: number;
  sidebarWidth: number;
  mainWidth: number;
  collapsed: boolean;
}): number {
  // Leave the reopen hysteresis above the automatic-collapse threshold.
  const chat = !collapsed && mainWidth <= MAIN_PANE_MIN_WIDTH
    ? MAIN_PANE_REOPEN_TARGET_WIDTH : Math.max(MAIN_PANE_MIN_WIDTH, mainWidth);
  return Math.max(WORK_PANEL_MIN_WIDTH, Math.round(
    containerWidth - (collapsed ? 0 : sidebarWidth) - chat,
  ));
}

export function clampWorkPanelChatWidth(width: number) {
  return Math.max(
    WORK_PANEL_CHAT_MIN_WIDTH,
    Math.min(WORK_PANEL_CHAT_MAX_WIDTH, Math.round(width)),
  );
}

export function workPanelChatWidthFromPointer(
  gesture: WorkPanelChatResizeGesture,
  clientX: number,
) {
  return clampWorkPanelChatWidth(
    gesture.startWidth + clientX - gesture.startClientX,
  );
}

export function parseWorkPanelChatWidth(input: unknown): number | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const width = (input as { width?: unknown }).width;
  if (
    typeof width !== "number" ||
    !Number.isSafeInteger(width) ||
    width < WORK_PANEL_CHAT_MIN_WIDTH ||
    width > WORK_PANEL_CHAT_MAX_WIDTH
  ) {
    return null;
  }
  return width;
}

export function committedWorkPanelChatWidth(
  gesture: WorkPanelChatResizeGesture,
  previewWidth: number,
  commit: boolean,
) {
  if (!commit || previewWidth === gesture.startWidth) return null;
  return previewWidth;
}
