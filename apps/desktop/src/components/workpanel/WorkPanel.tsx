import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useBlockingOverlayActive } from "../../lib/blocking-overlay";
import { workPanelViews } from "@asterdesk/shared";
import type { BrowserState, PluginViewMeta } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { isRemoteProjectPath } from "../../lib/sidebar-session-groups";
import {
  workPanelTabReorderInsertAfter,
  workPanelTabReorderScrollDelta,
  workPanelTabReorderShouldArm,
} from "../../lib/work-panel-tab-reorder";
import {
  observeActiveTabScroll,
} from "../../lib/work-panel-tab-scroll";
import {
  isKnownWorkPanelTab,
  parsePluginViewRef,
  pluginWorkPanelTab,
  toolWorkPanelTab,
} from "../../lib/work-panel-tabs";
import { pluginViewIcon, pluginViewInitial } from "../../lib/plugin-view-icons";
import { pluginViewBrowserTabs, pluginViewPageKey } from "../../lib/plugin-view-context";
import { useAppStore } from "../../stores/app-store";
import type { WorkPanelTab } from "../../stores/app-store";
import { cx } from "../ui";
import { TooltipButton } from "../ui";
import type { IconProps } from "../icons";
import {
  IconBot,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconDiff,
  IconFileText,
  IconGlobe,
  IconPanelMaximize,
  IconPanelRestore,
  IconPlug,
  IconPlus,
} from "../icons";
import { ReviewTab } from "./ReviewTab";
import { FilesTab } from "./FilesTab";
import { PluginViewTab } from "./PluginViewTab";
import { SubagentPanel } from "./SubagentPanel";
import { SideAskPanel } from "../SideAskPanel";
import type { SubagentPanelSelection } from "../../lib/subagent-panel";
import {
  MAIN_PANE_MIN_WIDTH,
  WORK_PANEL_DEFAULT_WIDTH,
  WORK_PANEL_MIN_WIDTH,
  SUBAGENT_PANEL_MAX_WIDTH,
  clampWorkPanelWidth,
  shouldCollapseWorkPanel,
  workPanelLayout,
  workPanelResetWidth,
  workPanelWidthBounds,
} from "../../lib/work-panel-resize";

const TAB_ICONS = {
  new: IconPlus,
  review: IconDiff,
  sideask: IconFileText,
  file: IconFileText,
  plugin: IconPlug,
} as const;

type WorkPanelResizeState = {
  pointerId: number;
  startClientX: number;
  startWidth: number;
  currentWidth: number;
  frame: number;
};

type WorkPanelTabReorderState = {
  pointerId: number;
  sourceTabId: string;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  targetTabId: string | null;
  insertAfter: boolean;
  armed: boolean;
  autoScrollFrame: number | null;
  onMove: (event: PointerEvent) => void;
  onUp: (event: PointerEvent) => void;
  onCancel: (event: PointerEvent) => void;
};

type WorkPanelTool = {
  id: string;
  tab: WorkPanelTab;
  label: string;
  icon: ComponentType<IconProps> | null;
  initial?: string;
  description?: string;
  shortcut?: string;
};

function tabLabel(
  tab: WorkPanelTab,
  t: (key: string) => string,
  pluginViews: PluginViewMeta[],
  browserState?: BrowserState | null,
) {
  if (tab.kind === "plugin") {
    const view = pluginViews.find((candidate) => candidate.ref === tab.resource);
    if (tab.resource === "pi.browser/browser" && browserState) {
      const title = browserState.title.trim();
      if (title) return title;
      try {
        const parsed = new URL(browserState.url);
        const path = parsed.pathname === "/" ? "" : parsed.pathname;
        return `${parsed.hostname}${path}` || "Browser";
      } catch {
        // Keep the regular tab fallback for incomplete browser state.
      }
    }
    if (tab.resource === "pi.browser/browser" && tab.title?.trim()) {
      return tab.title.trim();
    }
    if (tab.resource === "pi.browser/browser" && tab.location) {
      try {
        const parsed = new URL(tab.location);
        const path = parsed.pathname === "/" ? "" : parsed.pathname;
        return `${parsed.hostname}${path}` || "Browser";
      } catch {
        const path = tab.location.replace(/\\/g, "/").split("/").filter(Boolean).at(-1);
        if (path) return path;
      }
    }
    // A view whose plugin was disabled mid-session no longer resolves; fall
    // back to its id rather than leaving the tab blank until it closes.
    return view?.title ?? tab.resource ?? t("panel.tabs.plugin");
  }
  if (tab.kind === "new") return t("panel.new.title");
  if (tab.kind === "sideask") return t("chat.sideAsk");
  if (tab.kind !== "file") return t(`panel.tabs.${tab.kind}`);
  const path = tab.resource ?? "";
  return path.split("/").filter(Boolean).pop() || t("panel.tabs.file");
}

function BrowserTabIcon({ favicon }: { favicon?: string }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [favicon]);

  if (favicon && !failed) {
    return (
      <img
        className="work-panel-tab-favicon"
        src={favicon}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    );
  }
  // Every browser tab keeps an icon seat. A missing or broken site favicon
  // falls back to the browser's globe instead of leaving the tab blank.
  return <IconGlobe size={14} />;
}

function workPanelTools(
  t: (key: string) => string,
  pluginViews: PluginViewMeta[],
): WorkPanelTool[] {
  // Host-owned tools stay next to plugin-contributed views in the launcher.
  return [
    {
      id: "review",
      tab: toolWorkPanelTab("review"),
      label: t("panel.tabs.review"),
      icon: IconDiff,
    },
    // Keep settings in the render catalog for existing tabs, but not as new tools.
    ...pluginViews.filter((view) => !view.isSettingsView).map((view) => {
      const Icon = pluginViewIcon(view.icon);
      return {
        id: view.ref,
        tab: pluginWorkPanelTab(view.pluginId, view.viewId),
        label: view.title,
        icon: Icon,
        ...(Icon ? {} : { initial: pluginViewInitial(view.title) }),
        description: view.pluginName,
      };
    }),
  ];
}

function ToolIcon({ item, size = 15 }: { item: WorkPanelTool; size?: number }) {
  if (item.icon) return <item.icon size={size} />;
  return (
    <span className="work-panel-view-initial" aria-hidden>
      {item.initial}
    </span>
  );
}

export function WorkPanel({
  panelBlocked = false,
  exiting = false,
  onExitAnimationEnd,
  subagentPanel = null,
  containerWidth = 0,
  sidebarCollapsed = false,
  sidebarExiting = false,
  sidebarWidth = 0,
  onAutoCollapseSidebar,
  maximized = false,
  temporaryWidth,
  onClose,
  onToggleMaximize,
  headerActions,
}: {
  /**
   * Hides every native surface in the panel. Both the preview browser and a
   * plugin view are `WebContentsView`s composited above renderer content, so a
   * blocking overlay must suppress them alike.
   */
  panelBlocked?: boolean;
  /** Plays work-panel-out; parent unmounts after animationend. */
  exiting?: boolean;
  onExitAnimationEnd?: () => void;
  /** Temporarily replaces the resource body with the selected subagent detail. */
  subagentPanel?: SubagentPanelSelection | null;
  /** Current renderer shell width used for the three-column budget. */
  containerWidth?: number;
  /** Sidebar state is part of the shared shell budget. */
  sidebarCollapsed?: boolean;
  /** Keep the dock in the budget while `sidebar-out` still occupies flex space. */
  sidebarExiting?: boolean;
  sidebarWidth?: number;
  /** Called on the first frame where the main pane would hit its hard floor. */
  onAutoCollapseSidebar?: () => void;
  /** Preview mode: the panel takes MainChat's width as well. */
  maximized?: boolean;
  /** Main-authorized plugin override; never written to the user's width preference. */
  temporaryWidth?: number;
  /** Hides the entire dock without closing its tabs or sessions. */
  onClose?: () => void;
  /** Toggles the preview mode from the panel header. */
  onToggleMaximize?: () => void;
  /** Keeps the shared visibility toggle reachable when chat is maximized away. */
  headerActions?: ReactNode;
}) {
  const { t } = useTranslation();
  const blockingOverlayActive = useBlockingOverlayActive();
  const remoteProject = useAppStore((s) => isRemoteProjectPath(s.workspace?.path));
  const liveTabs = useAppStore((s) => s.workPanelTabs);
  const liveTabId = useAppStore((s) => s.activeWorkPanelTabId);
  const liveSessionId = useAppStore((s) => s.activeSessionId);
  const workPanelContexts = useAppStore((s) => s.workPanelContexts);
  const requestedOpen = useAppStore((s) => s.workPanelOpen || Boolean(
    s.subagentPanel && s.subagentPanel.sessionId === s.activeSessionId,
  ));
  // The shell survives session changes. Keep the outgoing tab's props during
  // close so it does not briefly open the destination's empty browser chrome.
  const presentation = useRef({ tabs: liveTabs, tabId: liveTabId, sessionId: liveSessionId });
  if (requestedOpen) presentation.current = { tabs: liveTabs, tabId: liveTabId, sessionId: liveSessionId };
  const { tabs: rawTabs, tabId: activeTabId, sessionId: activeSessionId } = presentation.current;
  const allViews = useAppStore((s) => s.pluginViews);
  const pluginViews = workPanelViews(allViews);
  const tabs = rawTabs.filter(tab => isKnownWorkPanelTab(tab) && (tab.kind !== "plugin" ||
    !allViews.some(view => view.ref === tab.resource && view.placement === "sidebar")));
  const width = useAppStore((s) => s.workPanelWidth);
  const activateTab = useAppStore((s) => s.activateWorkPanelTab);
  const reorderTabs = useAppStore((s) => s.reorderWorkPanelTabs);
  const closeTab = useAppStore((s) => s.closeWorkPanelTab);
  const openWorkPanelTab = useAppStore((s) => s.openWorkPanelTab);
  const openNewWorkPanelTab = useAppStore((s) => s.openNewWorkPanelTab);
  const replaceWorkPanelTab = useAppStore((s) => s.replaceWorkPanelTab);
  const setWidth = useAppStore((s) => s.setWorkPanelWidth);
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const browserTabActive =
    activeTab?.kind === "plugin" && activeTab.resource === "pi.browser/browser";
  const tabOrderKey = tabs.map((tab) => tab.id).join("\u001f");
  const tools = workPanelTools(t, pluginViews);
  const [observedBrowserState, setBrowserState] = useState<BrowserState | null>(null);
  const browserState = observedBrowserState?.tabId === activeTabId ? observedBrowserState : null;

  const [panelDragWidth, setPanelDragWidth] = useState<number | null>(null);
  const panelResizeState = useRef<WorkPanelResizeState | null>(null);
  const tabReorderState = useRef<WorkPanelTabReorderState | null>(null);
  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });
  const suppressTabClickRef = useRef(false);
  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const newTabButtonRef = useRef<HTMLButtonElement | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    tabId: string;
    insertAfter: boolean;
  } | null>(null);
  const [nativeSurfaceReadyForExit, setNativeSurfaceReadyForExit] =
    useState(false);

  useEffect(() => {
    let mounted = true;
    const off = api.onBrowserState((state) => {
      if (!mounted) return;
      if (state.tabId === useAppStore.getState().activeWorkPanelTabId) setBrowserState(state);
      // Native events describe an existing page, not an instruction to open it.
      useAppStore.getState().updateWorkPanelBrowserState(state);
    });
    void api
      .browserGetState()
      .then((state) => {
        if (mounted && state?.tabId === useAppStore.getState().activeWorkPanelTabId) setBrowserState(state);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
      off();
    };
  }, []);

  const requestedPanelWidth = panelDragWidth === null && temporaryWidth !== undefined ? temporaryWidth : clampWorkPanelWidth(panelDragWidth ?? width);
  // The first render can precede ResizeObserver's first notification. Use a
  // conservative shell estimate for that frame; the measured width takes over
  // before a user can interact with the divider.
  const sidebarOccupiesBudget = !sidebarCollapsed || sidebarExiting;
  const budgetWidth =
    containerWidth > 0
      ? containerWidth
      : requestedPanelWidth +
        (sidebarOccupiesBudget ? sidebarWidth : 0) +
        MAIN_PANE_MIN_WIDTH;
  const layout = workPanelLayout({
    containerWidth: budgetWidth,
    sidebarWidth,
    sidebarCollapsed: !sidebarOccupiesBudget,
    requestedPanelWidth,
    maximized,
    panelMaxWidth: subagentPanel ? SUBAGENT_PANEL_MAX_WIDTH : undefined,
  });
  const renderPanelWidth = layout.panelWidth;
  const isResizing = panelDragWidth !== null;

  useLayoutEffect(() => {
    if (temporaryWidth === undefined && !exiting && layout.shouldCollapseSidebar) onAutoCollapseSidebar?.();
  }, [exiting, layout.shouldCollapseSidebar, onAutoCollapseSidebar, temporaryWidth]);

  useLayoutEffect(() => {
    // Let the sidebar finish yielding its width before evaluating the dock's
    // final budget. A window too narrow for both columns closes the dock.
    if (!requestedOpen || exiting || maximized || sidebarExiting || layout.shouldCollapseSidebar) return;
    if (!shouldCollapseWorkPanel(renderPanelWidth)) return;
    if (temporaryWidth === undefined) setWidth(Math.max(WORK_PANEL_DEFAULT_WIDTH, width));
    onClose?.();
  }, [requestedOpen, exiting, maximized, sidebarExiting, layout.shouldCollapseSidebar, renderPanelWidth, width, setWidth, onClose, temporaryWidth]);

  useEffect(() => {
    if (isResizing) {
      document.documentElement.setAttribute("data-work-panel-resizing", "true");
    } else {
      document.documentElement.removeAttribute("data-work-panel-resizing");
    }
    return () => {
      document.documentElement.removeAttribute("data-work-panel-resizing");
    };
  }, [isResizing]);

  useEffect(() => {
    if (!exiting) {
      setNativeSurfaceReadyForExit(false);
      return;
    }
    // Plugin views (and the host guest clamped to them) hide via `blocked`
    // before the dock CSS animation starts.
    setNativeSurfaceReadyForExit(true);
  }, [exiting]);

  // A browser tab is a native WebContentsView painted above the DOM, so the
  // maximized dock used to put a live page over the restore control and trap
  // the user with no way out. Restore now stays rendered whenever maximized
  // (see the header buttons) and Escape exits, so no forced un-maximize here.

  // Escape leaves the maximized dock.
  // button, and the reliable way out when a native browser view covers the
  // chrome: the page can swallow clicks, but the shell keeps the key.
  useEffect(() => {
    if (!maximized) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // A tab drag already owns Escape, and plugin views may consume it first.
      if (tabReorderState.current) return;
      event.preventDefault();
      onToggleMaximize?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [maximized, onToggleMaximize]);

  useLayoutEffect(() => {
    if (!activeTabId) return;
    const strip = tabStripRef.current;
    const tab = tabButtonRefs.current[activeTabId]?.parentElement;
    if (!strip || !tab) return;
    // Observe after layout instead of forcing another document-wide layout in
    // the session-switch commit. Initial observation also handles a new active
    // tab of the same size; disconnect fences callbacks from a departed tab.
    return observeActiveTabScroll(strip, tab);
  }, [activeTabId, tabOrderKey]);

  useLayoutEffect(() => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const update = () => {
      const left = strip.scrollLeft > 1;
      const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
      setTabOverflow(previous => previous.left === left && previous.right === right
        ? previous : { left, right });
    };
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    for (const tab of strip.children) observer.observe(tab);
    strip.addEventListener("scroll", update, { passive: true });
    update();
    return () => { observer.disconnect(); strip.removeEventListener("scroll", update); };
  }, [tabOrderKey, subagentPanel]);

  const finishTabReorder = useCallback(
    (keepClickSuppressed = false) => {
      const state = tabReorderState.current;
      if (state) {
        window.removeEventListener("pointermove", state.onMove, true);
        window.removeEventListener("pointerup", state.onUp, true);
        window.removeEventListener("pointercancel", state.onCancel, true);
        if (state.autoScrollFrame !== null) {
          cancelAnimationFrame(state.autoScrollFrame);
          state.autoScrollFrame = null;
        }
        tabReorderState.current = null;
      }
      if (!keepClickSuppressed) suppressTabClickRef.current = false;
      setDraggingTabId(null);
      setDropIndicator(null);
      document.documentElement.removeAttribute("data-work-panel-tab-reordering");
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !tabReorderState.current) return;
      event.preventDefault();
      finishTabReorder();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      finishTabReorder();
    };
  }, [finishTabReorder]);

  const reorderTab = useCallback(
    (sourceTabId: string, targetTabId: string, insertAfter: boolean) => {
      if (sourceTabId === targetTabId) return;
      reorderTabs(sourceTabId, targetTabId, insertAfter);
      requestAnimationFrame(() => {
        tabButtonRefs.current[sourceTabId]?.focus({ preventScroll: true });
      });
    },
    [reorderTabs],
  );

  const beginTabReorder = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>, sourceTabId: string) => {
      if (
        event.button !== 0 ||
        event.pointerType === "touch" ||
        tabReorderState.current
      ) {
        return;
      }
      suppressTabClickRef.current = false;

      const updateDropTarget = (state: WorkPanelTabReorderState) => {
        const strip = tabStripRef.current;
        const target = strip
          ? document
              .elementFromPoint(state.lastClientX, state.lastClientY)
              ?.closest<HTMLElement>("[data-work-panel-tab-id]")
          : null;
        if (!strip) {
          state.targetTabId = null;
          setDropIndicator(null);
          return;
        }

        // A browser tab can be dropped just beyond the final visible tab. In
        // that case there is no element under the pointer, so use the first or
        // last tab as an explicit edge target instead of cancelling the move.
        let resolvedTarget = target && strip.contains(target) ? target : null;
        let edgeInsertAfter = false;
        if (!resolvedTarget) {
          const rect = strip.getBoundingClientRect();
          const inStrip =
            state.lastClientY >= rect.top && state.lastClientY <= rect.bottom;
          if (inStrip && tabs.length > 1) {
            const candidates = [
              ...strip.querySelectorAll<HTMLElement>("[data-work-panel-tab-id]"),
            ].filter((candidate) => candidate.dataset.workPanelTabId !== state.sourceTabId);
            if (state.lastClientX <= rect.left + 24) {
              resolvedTarget = candidates[0] ?? null;
            } else if (state.lastClientX >= rect.right - 24) {
              resolvedTarget = candidates.at(-1) ?? null;
              edgeInsertAfter = true;
            }
          }
        }
        if (!resolvedTarget) {
          state.targetTabId = null;
          setDropIndicator(null);
          return;
        }

        const targetTabId = resolvedTarget.dataset.workPanelTabId;
        if (!targetTabId || targetTabId === state.sourceTabId) {
          state.targetTabId = null;
          setDropIndicator(null);
          return;
        }
        const targetRect = resolvedTarget.getBoundingClientRect();
        const insertAfter = edgeInsertAfter || workPanelTabReorderInsertAfter(
          state.lastClientX,
          targetRect.left,
          targetRect.width,
        );
        state.targetTabId = targetTabId;
        state.insertAfter = insertAfter;
        setDropIndicator({ tabId: targetTabId, insertAfter });
      };

      const startAutoScroll = (state: WorkPanelTabReorderState) => {
        if (state.autoScrollFrame !== null) return;
        const tick = () => {
          const current = tabReorderState.current;
          const strip = tabStripRef.current;
          if (!current || current !== state || !current.armed || !strip) {
            state.autoScrollFrame = null;
            return;
          }
          const stripRect = strip.getBoundingClientRect();
          if (
            current.lastClientY < stripRect.top ||
            current.lastClientY > stripRect.bottom ||
            strip.scrollWidth <= strip.clientWidth
          ) {
            current.autoScrollFrame = null;
            return;
          }
          const delta = workPanelTabReorderScrollDelta(
            current.lastClientX,
            stripRect.left,
            stripRect.right,
          );
          if (!delta) {
            current.autoScrollFrame = null;
            return;
          }
          const maxScrollLeft = strip.scrollWidth - strip.clientWidth;
          const nextScrollLeft = Math.min(
            maxScrollLeft,
            Math.max(0, strip.scrollLeft + delta),
          );
          if (nextScrollLeft === strip.scrollLeft) {
            current.autoScrollFrame = null;
            return;
          }
          strip.scrollLeft = nextScrollLeft;
          updateDropTarget(current);
          current.autoScrollFrame = requestAnimationFrame(tick);
        };
        state.autoScrollFrame = requestAnimationFrame(tick);
      };

      const onMove = (moveEvent: PointerEvent) => {
        const state = tabReorderState.current;
        if (!state || state.pointerId !== moveEvent.pointerId) return;
        state.lastClientX = moveEvent.clientX;
        state.lastClientY = moveEvent.clientY;
        if (!state.armed) {
          if (
            !workPanelTabReorderShouldArm(
              moveEvent.clientX - state.startClientX,
              moveEvent.clientY - state.startClientY,
            )
          ) return;
          state.armed = true;
          suppressTabClickRef.current = true;
          document.documentElement.setAttribute(
            "data-work-panel-tab-reordering",
            "true",
          );
          setDraggingTabId(state.sourceTabId);
        }
        moveEvent.preventDefault();
        updateDropTarget(state);
        startAutoScroll(state);
      };

      const onUp = (upEvent: PointerEvent) => {
        const state = tabReorderState.current;
        if (!state || state.pointerId !== upEvent.pointerId) return;
        if (state.armed) {
          upEvent.preventDefault();
          if (state.targetTabId) {
            reorderTab(state.sourceTabId, state.targetTabId, state.insertAfter);
          }
          finishTabReorder(true);
          return;
        }
        finishTabReorder();
      };
      const onCancel = (cancelEvent: PointerEvent) => {
        if (tabReorderState.current?.pointerId !== cancelEvent.pointerId) return;
        finishTabReorder();
      };
      const state: WorkPanelTabReorderState = {
        pointerId: event.pointerId,
        sourceTabId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        lastClientX: event.clientX,
        lastClientY: event.clientY,
        targetTabId: null,
        insertAfter: false,
        armed: false,
        autoScrollFrame: null,
        onMove,
        onUp,
        onCancel,
      };
      tabReorderState.current = state;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
    },
    [finishTabReorder, reorderTab, tabs],
  );

  const selectTool = useCallback(
    (item: WorkPanelTool, sourceTabId?: string) => {
      if (sourceTabId) {
        replaceWorkPanelTab(sourceTabId, item.tab);
        return;
      }
      const existing = tabs.find((tab) => tab.id === item.tab.id);
      if (existing) activateTab(existing.id);
      else openWorkPanelTab(item.tab);
    },
    [activateTab, openWorkPanelTab, replaceWorkPanelTab, tabs],
  );

  const closeTabAndFocus = useCallback(
    (tabId: string) => {
      const index = tabs.findIndex((tab) => tab.id === tabId);
      const nextTab = index >= 0 ? tabs[index + 1] ?? tabs[index - 1] : undefined;
      closeTab(tabId);
      requestAnimationFrame(() => {
        if (nextTab) tabButtonRefs.current[nextTab.id]?.focus();
        else newTabButtonRef.current?.focus();
      });
    },
    [closeTab, tabs],
  );

  const onTabKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, tabId: string) => {
      const index = tabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) return;
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        closeTabAndFocus(tabId);
        return;
      }
      if (event.altKey && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
        event.preventDefault();
        const target = tabs[index + (event.key === "ArrowLeft" ? -1 : 1)];
        if (!target) return;
        reorderTab(tabId, target.id, event.key === "ArrowRight");
        return;
      }
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const nextIndex =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? tabs.length - 1
            : event.key === "ArrowLeft"
              ? (index - 1 + tabs.length) % tabs.length
              : (index + 1) % tabs.length;
      const nextTab = tabs[nextIndex];
      if (!nextTab) return;
      activateTab(nextTab.id);
      requestAnimationFrame(() => tabButtonRefs.current[nextTab.id]?.focus());
    },
    [activateTab, closeTabAndFocus, reorderTab, tabs],
  );

  const onTabStripWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const strip = event.currentTarget;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    if (strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft += event.deltaY;
    event.preventDefault();
  };

  const finishPanelResize = useCallback(
    (target: HTMLDivElement, pointerId: number, cancelled: boolean) => {
      const drag = panelResizeState.current;
      if (drag?.pointerId !== pointerId) return;
      panelResizeState.current = null;
      if (drag.frame) cancelAnimationFrame(drag.frame);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      setPanelDragWidth(null);
      if (!cancelled && drag.currentWidth !== drag.startWidth) {
        setWidth(drag.currentWidth);
      }
    },
    [setWidth],
  );

  const onPanelResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      // While maximized there is no second column to trade width with.
      if (maximized || exiting) return;
      if (event.button !== 0 || panelResizeState.current) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus({ preventScroll: true });
      const startWidth = clampWorkPanelWidth(renderPanelWidth);
      panelResizeState.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startWidth,
        currentWidth: startWidth,
        frame: 0,
      };
      setPanelDragWidth(startWidth);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [exiting, maximized, renderPanelWidth],
  );

  const onPanelResizeMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = panelResizeState.current;
    if (drag?.pointerId !== event.pointerId) return;
    const nextWidth = drag.startWidth + drag.startClientX - event.clientX;
    if (shouldCollapseWorkPanel(nextWidth)) {
      // End capture and cancel its pending frame before closing. Late pointer
      // events must not persist a tiny width or reopen the outgoing dock.
      finishPanelResize(event.currentTarget, event.pointerId, true);
      setWidth(Math.max(WORK_PANEL_DEFAULT_WIDTH, drag.currentWidth));
      onClose?.();
      return;
    }
    drag.currentWidth = subagentPanel ? Math.min(nextWidth, layout.maxPanelWidth) : nextWidth;
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      if (panelResizeState.current !== drag) return;
      drag.frame = 0;
      setPanelDragWidth(drag.currentWidth);
    });
  }, [finishPanelResize, layout.maxPanelWidth, onClose, setWidth, subagentPanel]);

  const onPanelResizeCommit = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      finishPanelResize(event.currentTarget, event.pointerId, false);
    },
    [finishPanelResize],
  );

  const onPanelResizeCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      finishPanelResize(event.currentTarget, event.pointerId, true);
    },
    [finishPanelResize],
  );

  useEffect(
    () => () => {
      const drag = panelResizeState.current;
      if (drag?.frame) cancelAnimationFrame(drag.frame);
      panelResizeState.current = null;
      document.documentElement.removeAttribute("data-work-panel-resizing");
    },
    [],
  );

  const onPanelResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const drag = panelResizeState.current;
      if (event.key === "Escape" && drag) {
        event.preventDefault();
        finishPanelResize(event.currentTarget, drag.pointerId, true);
        return;
      }
      // While maximized there is no second column to trade width with.
      if (maximized || exiting) return;
      const step = event.shiftKey ? 32 : 16;
      const { minimum, maximum } = workPanelWidthBounds(layout.maxPanelWidth);
      let nextWidth: number | null = null;
      if (event.key === "ArrowLeft") nextWidth = renderPanelWidth + step;
      else if (event.key === "ArrowRight") nextWidth = renderPanelWidth - step;
      else if (event.key === "Home") nextWidth = minimum;
      else if (event.key === "End") nextWidth = maximum;
      if (nextWidth === null) return;
      event.preventDefault();
      if (shouldCollapseWorkPanel(nextWidth)) {
        setWidth(Math.max(WORK_PANEL_DEFAULT_WIDTH, renderPanelWidth));
        onClose?.();
        return;
      }
      setWidth(clampWorkPanelWidth(nextWidth));
    },
    [exiting, finishPanelResize, layout.maxPanelWidth, maximized, renderPanelWidth, setWidth, onClose],
  );

  /**
   * Double-click restores the shared usable width. If the window cannot fit
   * both columns, the layout effect collapses the dock instead.
   */
  const onPanelResizeReset = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      // While maximized there is no second column to trade width with.
      if (maximized || exiting) return;
      // A gesture that is still open (a second pointer) must not overwrite the
      // reset when it is finally released.
      const drag = panelResizeState.current;
      if (drag) finishPanelResize(event.currentTarget, drag.pointerId, true);
      setPanelDragWidth(null);
      setWidth(workPanelResetWidth());
    },
    [exiting, finishPanelResize, maximized, setWidth],
  );

  const activePluginView =
    activeTab?.kind === "plugin"
      ? pluginViews.find((view) => view.ref === activeTab.resource)
      : undefined;
  const scope = browserTabActive ? "global" : activePluginView?.scope;
  const pageKey = useAppStore((s) => pluginViewPageKey(scope, activeSessionId, s));
  const activeLabel = activeTab
    ? tabLabel(
        activeTab,
        t,
        pluginViews,
        activeTab.kind === "plugin" && activeTab.resource === "pi.browser/browser"
          ? browserState
          : null,
      )
    : t("panel.title");
  const domGuests = window.piDesktop?.workPanelGuestBackend === "webview" && activePluginView?.layout !== "focus";
  const exitAnimationReady = exiting && (domGuests || nativeSurfaceReadyForExit);
  const panelStyle = {
    width: renderPanelWidth,
    maxWidth: layout.maxPanelWidth,
    "--work-panel-width": `${renderPanelWidth}px`,
  } as CSSProperties;

  return (
    <aside
      className={cx(
        "work-panel",
        maximized && "is-maximized",
        exiting && !exitAnimationReady && "is-exit-pending",
        exitAnimationReady && "is-exiting",
      )}
      style={panelStyle}
      data-testid="work-panel"
      data-guest-backend={domGuests ? "webview" : "native"}
      data-resizing={isResizing ? "true" : undefined}
      data-exiting={exiting ? "true" : undefined}
      onAnimationEnd={(event) => {
        if (!exitAnimationReady) return;
        if (event.target !== event.currentTarget) return;
        if (!event.animationName.startsWith("work-panel-out")) return;
        onExitAnimationEnd?.();
      }}
    >
      <div
        className="work-panel-resize no-drag"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("panel.resize")}
        aria-valuemin={WORK_PANEL_MIN_WIDTH}
        aria-valuemax={Math.max(WORK_PANEL_MIN_WIDTH, layout.maxPanelWidth)}
        aria-valuenow={Math.round(panelDragWidth ?? renderPanelWidth)}
        aria-disabled={maximized || undefined}
        data-maximized={maximized ? "true" : undefined}
        tabIndex={0}
        onPointerDown={onPanelResizeStart}
        onPointerMove={onPanelResizeMove}
        onPointerUp={onPanelResizeCommit}
        onPointerCancel={onPanelResizeCancel}
        onLostPointerCapture={onPanelResizeCancel}
        onKeyDown={onPanelResizeKeyDown}
        onDoubleClick={onPanelResizeReset}
      />
      <div className="work-panel-viewport">
      <div className="work-panel-main">
        <header className="work-panel-header">
          <div
            className="work-panel-tab-strip-wrap no-drag"
            data-overflow-left={tabOverflow.left || undefined}
            data-overflow-right={tabOverflow.right || undefined}
          >
            {subagentPanel ? (
              <div className="work-panel-subagent-heading" aria-label={t("panel.subagent")}>
                <IconBot size={15} />
                <span>{t("panel.subagent")}</span>
              </div>
            ) : (
              <>
              <div
                ref={tabStripRef}
                className="work-panel-tab-strip"
                data-multiple={tabs.length > 1 ? "true" : undefined}
                role="tablist"
                aria-label={t("panel.tabsLabel")}
                onWheel={onTabStripWheel}
              >
                {tabs.map((tab) => {
                  const isBrowserTab =
                    tab.kind === "plugin" && tab.resource === "pi.browser/browser";
                  const selected = tab.id === activeTabId;
                  const agentConnected = isBrowserTab && tab.agentConnected === true;
                  const agentLabel = t("panel.browserAgentActive");
                  const label = tabLabel(
                    tab,
                    t,
                    pluginViews,
                    isBrowserTab && selected ? browserState : null,
                  );
                  // The live state is authoritative while it belongs to this
                  // tab, but it can be empty or not yet arrived. Falling back to
                  // the icon the tab already recorded keeps a real site icon
                  // from collapsing to the globe in between.
                  const live =
                    selected && browserState?.tabId?.trim() === tab.id
                      ? browserState.favicon?.trim()
                      : undefined;
                  const favicon = isBrowserTab ? live || tab.favicon : undefined;
                  const Icon =
                    tab.kind === "plugin"
                      ? pluginViewIcon(
                          pluginViews.find((view) => view.ref === tab.resource)?.icon,
                        ) ?? TAB_ICONS.plugin
                      : TAB_ICONS[tab.kind];
                  return (
                    <div
                      className={cx(
                        "work-panel-tab",
                        isBrowserTab && "work-panel-tab-browser",
                        agentConnected && "is-agent-connected",
                        selected && "active",
                        draggingTabId === tab.id && "is-dragging",
                        dropIndicator?.tabId === tab.id &&
                          (dropIndicator.insertAfter ? "is-drop-after" : "is-drop-before"),
                      )}
                      data-work-panel-tab-id={tab.id}
                      key={tab.id}
                    >
                      <button
                        ref={(node) => {
                          tabButtonRefs.current[tab.id] = node;
                        }}
                        type="button"
                        role="tab"
                        id={`work-panel-tab-${tab.id}`}
                        aria-selected={selected}
                        aria-controls={`work-panel-surface-${tab.id}`}
                        tabIndex={selected ? 0 : -1}
                        aria-grabbed={draggingTabId === tab.id}
                        aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                        className="work-panel-tab-button"
                        title={
                          isBrowserTab
                            ? `${label} · ${t("panel.tabs.browser")}`
                            : tab.resource ?? label
                        }
                        onPointerDown={(event) => beginTabReorder(event, tab.id)}
                        onDragStart={(event) => event.preventDefault()}
                        onClick={() => {
                          if (suppressTabClickRef.current) {
                            suppressTabClickRef.current = false;
                            return;
                          }
                          activateTab(tab.id);
                        }}
                        onAuxClick={(event) => {
                          if (event.button !== 1) return;
                          event.preventDefault();
                          closeTabAndFocus(tab.id);
                        }}
                        onKeyDown={(event) => onTabKeyDown(event, tab.id)}
                      >
                        <span
                          className="work-panel-tab-icon"
                          aria-hidden="true"
                        >
                          {isBrowserTab ? <BrowserTabIcon favicon={favicon} /> : <Icon size={14} />}
                        </span>
                        <span className="work-panel-tab-label">{label}</span>
                        {agentConnected ? <span className="work-panel-tab-ai" title={agentLabel} aria-label={agentLabel}>AI</span> : null}
                      </button>
                      <button
                        type="button"
                        className="work-panel-tab-close"
                        aria-label={t("panel.closeTab", { name: label })}
                        title={t("panel.closeTab", { name: label })}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => closeTabAndFocus(tab.id)}
                      >
                        <IconClose size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
              {tabOverflow.left && (
                <TooltipButton
                  className="work-panel-tab-scroll work-panel-tab-scroll-back"
                  tooltip={t("panel.scrollTabsLeft")}
                  ariaLabel={t("panel.scrollTabsLeft")}
                  onClick={() => {
                    const strip = tabStripRef.current;
                    if (strip) strip.scrollLeft -= Math.max(48, strip.clientWidth * 0.8);
                  }}
                ><IconChevronLeft size={14} /></TooltipButton>
              )}
              {tabOverflow.right && (
                <TooltipButton
                  className="work-panel-tab-scroll work-panel-tab-scroll-forward"
                  tooltip={t("panel.scrollTabsRight")}
                  ariaLabel={t("panel.scrollTabsRight")}
                  onClick={() => {
                    const strip = tabStripRef.current;
                    if (strip) strip.scrollLeft += Math.max(48, strip.clientWidth * 0.8);
                  }}
                ><IconChevronRight size={14} /></TooltipButton>
              )}
              </>
            )}
          </div>
          <div className="work-panel-actions no-drag">
            {!subagentPanel && (
              <TooltipButton
                ref={newTabButtonRef}
                type="button"
                className="work-panel-new-tab"
                tooltip={t("panel.new.open")}
                ariaLabel={t("panel.new.open")}
                onClick={openNewWorkPanelTab}
              >
                {/* 15px, matching the window controls on the same strip: the
                    two are the same 44px square in one visual column. */}
                <IconPlus size={15} />
              </TooltipButton>
            )}
            {headerActions}
            {/* Restore must stay reachable while maximized. Hiding this button
                whenever a browser tab was active removed the only way back out,
                leaving a full-screen web page with no visible exit. */}
            {!browserTabActive || maximized ? (
              <TooltipButton
                type="button"
                className="work-panel-maximize"
                tooltip={t(maximized ? "panel.restore" : "panel.maximize")}
                ariaLabel={t(maximized ? "panel.restore" : "panel.maximize")}
                aria-pressed={maximized}
                onClick={() => onToggleMaximize?.()}
              >
                {maximized ? (
                  <IconPanelRestore size={15} />
                ) : (
                  <IconPanelMaximize size={15} />
                )}
              </TooltipButton>
            ) : null}
          </div>
        </header>
        <div className="work-panel-body">
          {subagentPanel ? <SubagentPanel selection={subagentPanel} /> : null}
          {tabs.some((tab) => tab.kind === "sideask") && (
            <div
              id="work-panel-surface-sideask"
              className="work-panel-tabpane"
              role="tabpanel"
              aria-labelledby="work-panel-tab-sideask"
              hidden={Boolean(subagentPanel) || activeTab?.kind !== "sideask"}
              style={subagentPanel || activeTab?.kind !== "sideask" ? { display: "none" } : undefined}
            >
              <SideAskPanel />
            </div>
          )}
          {!subagentPanel && activeTab?.kind === "review" && (
            <div
              id={`work-panel-surface-${activeTab.id}`}
              className="work-panel-tabpane"
              role="tabpanel"
              aria-labelledby={`work-panel-tab-${activeTab.id}`}
            >
              <ReviewTab />
            </div>
          )}
          {!subagentPanel && activeTab?.kind === "file" && (
            <div
              key={activeTab.id}
              id={`work-panel-surface-${activeTab.id}`}
              className="work-panel-tabpane"
              role="tabpanel"
              aria-labelledby={`work-panel-tab-${activeTab.id}`}
            >
              {remoteProject ? <p role="status">{t("project.remoteReadOnly")}</p> : <FilesTab />}
            </div>
          )}
          {!subagentPanel &&
            activeTab?.kind === "plugin" &&
            (() => {
              const ref = parsePluginViewRef(activeTab.resource);
              if (!ref) return null;
              return (
                <div
                  key={activeTab.id}
                  id={`work-panel-surface-${activeTab.id}`}
                  className="work-panel-tabpane"
                  role="tabpanel"
                  aria-labelledby={`work-panel-tab-${activeTab.id}`}
                >
                  <PluginViewTab
                    pluginId={ref.pluginId}
                    viewId={ref.viewId}
                    title={activeLabel}
                    icon={activePluginView?.icon}
                    scope={scope}
                    pageKey={pageKey}
                    sessionId={activeSessionId ?? undefined}
                    tabId={activeTab.id}
                    location={activeTab.location}
                    openRequest={activeTab.openRequest}
                    browserTabs={browserTabActive ? pluginViewBrowserTabs(activeSessionId, {
                      activeSessionId: liveSessionId,
                      workPanelTabs: liveTabs,
                      workPanelContexts,
                    }) : undefined}
                    // Native WebContentsViews composite above renderer content.
                    blocked={(!domGuests || activePluginView?.layout === "focus") && (exiting || panelBlocked || blockingOverlayActive)}
                  />
                </div>
              );
            })()}
          {!subagentPanel && (!activeTab || activeTab.kind === "new") && (
            <div
              className="work-panel-tabpane"
              data-testid="work-panel-empty"
              id={activeTab ? `work-panel-surface-${activeTab.id}` : undefined}
              role={activeTab ? "tabpanel" : undefined}
              aria-labelledby={
                activeTab ? `work-panel-tab-${activeTab.id}` : undefined
              }
            >
              <div className="work-panel-launcher">
                <div className="work-panel-launcher-title">{t("panel.new.title")}</div>
                <div
                  className="work-panel-launcher-list"
                  role="group"
                  aria-label={t("panel.toolsAndPanels")}
                >
                  {tools.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="work-panel-launcher-row"
                      data-work-panel-launcher-item={item.id}
                      onClick={() =>
                        selectTool(
                          item,
                          activeTab?.kind === "new" ? activeTab.id : undefined,
                        )
                      }
                    >
                      <span className="work-panel-launcher-icon" aria-hidden>
                        <ToolIcon item={item} />
                      </span>
                      <span className="work-panel-launcher-label">{item.label}</span>
                      {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      </div>
    </aside>
  );
}
