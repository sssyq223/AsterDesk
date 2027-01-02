import { applyAppearanceColors } from "../../lib/appearance-colors";
import {
  type AppMenuCommand,
  isActiveInProject,
  isThemeColorScheme,
  KEYBOARD_SHORTCUTS,
  type KeyboardShortcutId,
  keybindingDisplayParts,
  keybindingMatchesEvent,
  resolveFontScale,
  resolveKeybinding,
  type ShortcutPlatform,
} from "@asterdesk/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createReminderDeliveryHandler, reminderNotificationText } from "../../lib/assistant-reminder-delivery";
import { notifyAssistantChime } from "../../lib/assistant-chime";
import { formatWorkElapsed } from "../../lib/assistant-work-overview";
import { useTranslation } from "react-i18next";
import { installRendererApi } from "../../capture/renderer-api";
import { StartupSplash } from "../../components/StartupSplash";
import { composerSuggestion } from "../chat/composer/plugins/suggestion-bridge";
import { api } from "../../lib/api";
import {
  clampSidebarWidth,
  loadSidebarWidth,
  saveSidebarWidth,
} from "../../lib/sidebar-preferences";
import { sidebarWidthBudget } from "../../lib/sidebar-resize";
import { commitWorkPanelPresentation } from "../../lib/work-panel-presentation";
import {
  MAIN_PANE_MIN_WIDTH,
  WORK_PANEL_MIN_WIDTH,
  sidebarReopenFitsDock,
  workPanelWidthForSidebarReopen,
  workPanelWidthForSidebarToggle,
} from "../../lib/work-panel-resize";
import { subscribeBrowserPreview } from "./browser-preview-bridge";
import { useAppStore } from "../../stores/app-store";
import { refreshPluginSessionChange } from "../../stores/runtime/plugin-session-refresh";
import { useSidebarTransition } from "./useSidebarTransition";
import { useTraySessions } from "./useTraySessions";
import { isContextCardPlugin, selectContextCardSession } from "../chat/context/context-card-session";
import { publishCardSelection } from "../../plugins/context-cards/api";

const MODIFIER_ONLY_KEYS = new Set([
  "Alt",
  "AltGraph",
  "Control",
  "Meta",
  "Shift",
]);

const PLUGIN_THEME_STYLE_ID = "pi-plugin-theme";

export function useAppShellRuntime() {
  const { t } = useTranslation();
  const platform = window.piDesktop?.platform ?? "darwin";
  const bootstrap = useAppStore((s) => s.bootstrap);
  const ready = useAppStore((s) => s.ready);
  const page = useAppStore((s) => s.page);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const showToast = useAppStore((s) => s.showToast);
  const handleAgentEvent = useAppStore((s) => s.handleAgentEvent);
  const handlePlansChanged = useAppStore((s) => s.handlePlansChanged);
  const abort = useAppStore((s) => s.abort);
  const settings = useAppStore((s) => s.settings);
  const subagentPanel = useAppStore((s) => s.subagentPanel);
  const closeSubagentPanel = useAppStore((s) => s.closeSubagentPanel);
  const workPanelOpen = useAppStore((s) => s.workPanelOpen);
  const workPanelWidth = useAppStore((s) => s.workPanelWidth);
  const workPanelTabs = useAppStore((s) => s.workPanelTabs);
  const activeWorkPanelTabId = useAppStore((s) => s.activeWorkPanelTabId);
  const browserWorkPanelActive = workPanelTabs.some(
    (tab) =>
      tab.id === activeWorkPanelTabId &&
      tab.kind === "plugin" &&
      tab.resource === "pi.browser/browser",
  );
  const subagentPanelOpen = Boolean(
    page === "chat" &&
      subagentPanel &&
      subagentPanel.sessionId === activeSessionId,
  );
  const pluginThemes = useAppStore((s) => s.pluginThemes);
  const refreshPluginThemes = useAppStore((s) => s.refreshPluginThemes);
  const plugins = useAppStore((s) => s.plugins);
  const projectPath = useAppStore((s) => s.workspace?.path ?? null);
  useLayoutEffect(() => {
    const unsubscribe = useAppStore.subscribe((next, prev) => composerSuggestion.syncOwners(next, prev));
    return () => {
      unsubscribe();
      composerSuggestion.clearRetained();
    };
  }, []);
  const showingPluginPage = page === "pluginView";
  const workPanelVisible = !showingPluginPage && (workPanelOpen || subagentPanelOpen);
  const cardSession = useAppStore(selectContextCardSession);
  const cardProject = cardSession?.projectPath ?? null;
  const hasSelectionView = useAppStore(s => s.pluginViews.some(view => view.placement !== "sidebar" && view.acceptsTranscriptSelection === true));
  const selectionEnabled = !!cardSession && (hasSelectionView || plugins.some(plugin =>
    isContextCardPlugin(plugin, cardSession.projectPath) ||
    (plugin.status === "ready" && plugin.composerTransforms?.length && isActiveInProject(plugin, cardSession.projectPath))
  ));
  // Publish before the card surface's passive read; clear on switches and shell teardown.
  useLayoutEffect(() => {
    if (!selectionEnabled || !activeSessionId) return;
    const report = () => console.warn("Plugin session selection unavailable");
    void publishCardSelection({ sessionId: activeSessionId, projectPath: cardProject }).catch(report);
    return () => { void publishCardSelection(null).catch(report); };
  }, [activeSessionId, cardProject, selectionEnabled]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSidebarWidth());
  const [sidebarTransferMainWidth, setSidebarTransferMainWidth] = useState<number | null>(null);
  const { sidebarEntering, sidebarExiting, handleSidebarAnimationEnd } = useSidebarTransition(
    sidebarCollapsed,
    ready && page !== "settings",
  );
  const [shellWidth, setShellWidth] = useState(0);
  const appShellRef = useRef<HTMLDivElement>(null);
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  const sidebarWidthRef = useRef(sidebarWidth);
  /**
   * The last width the user actually committed. A drag preview never writes
   * it, so a drag that collapses the sidebar and a later reopen return the
   * preferred column instead of the narrow preview the gesture stopped at.
   */
  const sidebarPreferredWidthRef = useRef(sidebarWidth);
  const shellWidthRef = useRef(shellWidth);
  const workPanelWidthRef = useRef(workPanelWidth);
  const workPanelOpenRef = useRef(workPanelVisible);
  const workPanelMaximizedRef = useRef(false);
  const autoCollapsedSidebarRef = useRef(false);
  // Set while the dock is being dismissed so the returning sidebar can take its
  // place. Declared with the other refs because `reopenSidebar` reads it.
  const dismissWorkPanelForSidebarRef = useRef(false);
  sidebarCollapsedRef.current = sidebarCollapsed;
  sidebarWidthRef.current = sidebarWidth;
  shellWidthRef.current = shellWidth;
  workPanelWidthRef.current = workPanelWidth;
  workPanelOpenRef.current = workPanelVisible;

  // The shell is a fixed client area: the three-column budget needs its real
  // measured width, not the native window bounds, because the reservation seam
  // stays at zero.
  useLayoutEffect(() => {
    const shell = appShellRef.current;
    if (!shell) return;
    const update = () => setShellWidth(Math.round(shell.clientWidth));
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(shell);
    return () => observer.disconnect();
  }, []);
  const resolveSidebarMax = () =>
    sidebarWidthBudget({
      containerWidth: appShellRef.current?.clientWidth || shellWidthRef.current,
      workPanelOpen: workPanelOpenRef.current,
      workPanelWidth: workPanelWidthRef.current,
      workPanelMaximized: workPanelMaximizedRef.current,
    });
  const handleSidebarWidthChange = useCallback((width: number) => {
    setSidebarWidth(clampSidebarWidth(width, resolveSidebarMax()));
  }, []);
  const handleSidebarWidthCommit = useCallback((width: number) => {
    const nextWidth = clampSidebarWidth(width, resolveSidebarMax());
    sidebarPreferredWidthRef.current = nextWidth;
    setSidebarWidth(nextWidth);
    saveSidebarWidth(nextWidth);
  }, []);
  const transferSidebarSpace = useCallback((collapsed: boolean, nextSidebarWidth: number) => {
    setSidebarTransferMainWidth(null);
    if (!workPanelOpenRef.current || workPanelMaximizedRef.current) return false;
    const shell = appShellRef.current;
    const main = shell?.querySelector<HTMLElement>(":scope > .main-pane");
    const panel = shell?.querySelector<HTMLElement>(":scope > .work-panel");
    if (!shell || !main || !panel || panel.dataset.exiting === "true") return false;
    const mainWidth = main.getBoundingClientRect().width;
    const nextPanelWidth = workPanelWidthForSidebarToggle({
      containerWidth: shell.clientWidth, sidebarWidth: nextSidebarWidth, mainWidth, collapsed,
    });
    const remainingMain = shell.clientWidth - (collapsed ? 0 : nextSidebarWidth) - nextPanelWidth;
    // A result under the dock's usable minimum is not a layout, it is the
    // leftover of a squeeze. Close the dock instead of committing a sliver that
    // would also be persisted and restored on the next launch.
    if (nextPanelWidth < WORK_PANEL_MIN_WIDTH) {
      useAppStore.getState().collapseWorkPanel();
      return true;
    }
    // During the sidebar's own animation, flex gives the work panel the exact
    // remaining pixels each frame. Do not run a second, independently timed
    // width animation or temporarily widen and rewrap the transcript.
    if (Math.abs(remainingMain - mainWidth) < 1) setSidebarTransferMainWidth(mainWidth);
    useAppStore.getState().setWorkPanelWidth(nextPanelWidth);
    return true;
  }, []);
  const handleSidebarResizeCollapse = useCallback(() => {
    transferSidebarSpace(true, sidebarWidthRef.current);
    autoCollapsedSidebarRef.current = false;
    setSidebarCollapsed(true);
  }, [transferSidebarSpace]);
  // Reopening must only spend the right column, mirroring the collapse
  // direction: the transcript keeps the width it already had and the work panel
  // gives width back, down to its usable floor, before the sidebar returns. It
  // deliberately does not route through `transferSidebarSpace` — that path
  // reserves MainChat first and computes the panel from what is left, which
  // starves the returning sidebar and needed two clicks to open.
  const reopenSidebar = useCallback(() => {
    if (!sidebarCollapsedRef.current) return;
    const preferredWidth = clampSidebarWidth(sidebarPreferredWidthRef.current);
    const width =
      appShellRef.current?.clientWidth ||
      shellWidthRef.current ||
      workPanelWidthRef.current + MAIN_PANE_MIN_WIDTH;
    // All three columns have a combined floor. When this window cannot hold the
    // sidebar, a usable transcript and a usable dock at once, the dock goes:
    // shaving it into a sliver leaves a column that shows nothing and cannot be
    // dragged back, which reads as a bug rather than a layout. The sidebar still
    // opens on this click — closing the dock is the price of returning, not a
    // reason to make the user click twice.
    // `dismissForSidebar` keeps the layout effect from auto-collapsing the
    // returning sidebar on the same frames the dock is leaving: that fight is
    // what made the toggle look like it closed the dock first and opened the
    // sidebar on a second click.
    if (
      workPanelOpenRef.current &&
      !workPanelMaximizedRef.current &&
      !sidebarReopenFitsDock({ containerWidth: width, sidebarWidth: preferredWidth })
    ) {
      setSidebarTransferMainWidth(null);
      dismissWorkPanelForSidebarRef.current = true;
      useAppStore.getState().collapseWorkPanel();
    } else if (workPanelOpenRef.current && !workPanelMaximizedRef.current) {
      const currentPanelWidth = workPanelWidthRef.current;
      const nextPanelWidth = workPanelWidthForSidebarReopen({
        containerWidth: width,
        sidebarWidth: preferredWidth,
        currentPanelWidth,
      });
      useAppStore.getState().setWorkPanelWidth(nextPanelWidth);
      // Pin the transcript only when chat really keeps its width. The panel
      // gives back what it can, but it must not drop below its own floor: below
      // that point the sidebar takes its pixels from MainChat and the transcript
      // has to yield, so pinning here would freeze a width the layout cannot
      // honour. The store write and this state land in the same batched commit,
      // so no frame renders between them.
      const main = appShellRef.current?.querySelector<HTMLElement>(":scope > .main-pane");
      const mainWidth = main ? Math.round(main.getBoundingClientRect().width) : 0;
      const chatAfter = width - preferredWidth - nextPanelWidth;
      const keepsChat = mainWidth > 0 && Math.abs(chatAfter - mainWidth) < 1;
      setSidebarTransferMainWidth(keepsChat ? mainWidth : null);
    }
    autoCollapsedSidebarRef.current = false;
    setSidebarWidth(preferredWidth);
    setSidebarCollapsed(false);
  }, []);
  useTraySessions({ setSearchOpen, reopenSidebar });

  // Stable identity: the keydown and native-menu handlers register once and
  // must never capture a stale `sidebarCollapsed`. Every invocation is a user
  // action, so it clears an automatic-collapse record before toggling.
  const toggleSidebar = useCallback(() => {
    autoCollapsedSidebarRef.current = false;
    if (sidebarCollapsedRef.current) reopenSidebar();
    else handleSidebarResizeCollapse();
  }, [reopenSidebar, handleSidebarResizeCollapse]);
  // The layout, not the user, yields the sidebar when the panel would push
  // MainChat under its floor. The record is remembered only until the panel
  // closes.
  // One exception: while the dock is being dismissed so the sidebar can return,
  // its own layout effect still reads the pre-dismiss budget. Honouring that
  // would collapse the sidebar the user just opened, so the request is ignored
  // for that transition.
  const autoCollapseSidebar = useCallback(() => {
    if (sidebarCollapsedRef.current) return;
    if (dismissWorkPanelForSidebarRef.current) return;
    setSidebarTransferMainWidth(null);
    autoCollapsedSidebarRef.current = true;
    setSidebarCollapsed(true);
  }, []);
  const [presentedWorkPanelOpen, setPresentedWorkPanelOpenState] = useState(false);
  const [workPanelMaximized, setWorkPanelMaximized] = useState(false);
  const [workPanelExiting, setWorkPanelExitingState] = useState(false);
  // A native browser view must remain docked beside chat. Keep the ref and
  // returned value guarded in the same render so there is no frame where the
  // WebContentsView can cover the conversation before the clearing effect.
  const renderedWorkPanelMaximized = !showingPluginPage && workPanelMaximized && !browserWorkPanelActive;
  workPanelMaximizedRef.current = renderedWorkPanelMaximized;
  const workPanelReservationRequest = useRef(0);
  const workPanelPresentationOwnerRef = useRef(activeSessionId);
  const [instantSessionLayout, setInstantSessionLayout] = useState(false);
  const [instantSessionWidths, setInstantSessionWidths] = useState(false);
  const instantPanelIntentRef = useRef<{ owner: string | null | undefined; open: boolean } | undefined>(undefined);
  const workPanelExitGeneration = useRef(0);
  const workPanelExitClosing = useRef(false);
  const presentedWorkPanelRef = useRef(false);
  // The dismissal lease lasts only until the dock has actually left. Clearing
  // it here keeps the automatic-collapse guard available to every later layout
  // squeeze instead of disabling it for the rest of the session.
  useEffect(() => {
    if (!presentedWorkPanelOpen) dismissWorkPanelForSidebarRef.current = false;
  }, [presentedWorkPanelOpen]);
  const workPanelExitingRef = useRef(false);
  const [backendDown, setBackendDown] = useState<
    {
      fatal: boolean;
      component?: string;
      message?: string;
      schema?: { found: number; supported: number };
    } | null
  >(null);
  // Boot-time notice that the build is not native to this CPU (for example
  // the Intel macOS build under Rosetta). It runs, just slower, so this is
  // a dismissible hint rather than a backend outage.
  const [archMismatch, setArchMismatch] = useState<{
    platform: string;
    processArch: string;
    machineArch: string;
  } | null>(null);
  const [splashPhase, setSplashPhase] = useState<"loading" | "exiting" | "done">(
    "loading",
  );
  const splashStartedAt = useRef(
    typeof performance !== "undefined" ? performance.now() : 0,
  );
  const bootstrapStartedRef = useRef(false);

  // Update transition refs atomically with their state, not from a passive
  // effect belonging to the previous conversation's render.
  const setPresentedWorkPanelOpen = useCallback((open: boolean) => {
    presentedWorkPanelRef.current = open;
    setPresentedWorkPanelOpenState(open);
  }, []);
  const setWorkPanelExiting = useCallback((exiting: boolean) => {
    workPanelExitingRef.current = exiting;
    setWorkPanelExitingState(exiting);
  }, []);

  useEffect(() => {
    if (
      subagentPanel &&
      (page !== "chat" || subagentPanel.sessionId !== activeSessionId)
    ) {
      closeSubagentPanel();
    }
  }, [activeSessionId, closeSubagentPanel, page, subagentPanel]);

  // Destination pages own the center pane. Leaving Chat while previewing must
  // restore that pane before the destination is presented; otherwise the
  // sidebar can change `page` successfully while the route stays unmounted.
  useEffect(() => {
    if (workPanelMaximized && page !== "chat" && page !== "pluginView") {
      setWorkPanelMaximized(false);
    }
  }, [page, workPanelMaximized]);

  useEffect(() => {
    if (browserWorkPanelActive && workPanelMaximized) {
      setWorkPanelMaximized(false);
    }
  }, [browserWorkPanelActive, workPanelMaximized]);


  // Preview mode: MainChat is not rendered and the panel takes its width as
  // well, so the user can read a wide plugin view or preview. Transient: it is
  // never persisted and it ends with the panel.
  const toggleWorkPanelMaximize = useCallback(() => {
    const state = useAppStore.getState();
    const active = state.workPanelTabs.find(
      (tab) => tab.id === state.activeWorkPanelTabId,
    );
    if (active?.kind === "plugin" && active.resource === "pi.browser/browser") {
      setWorkPanelMaximized(false);
      return;
    }
    setWorkPanelMaximized((current) => !current);
  }, []);

  // A session selection is a layout replacement, not a manual panel toggle.
  // Commit its target allocation before paint, without awaiting a zero-width
  // reservation or carrying the outgoing session's exit animation into chat.
  useLayoutEffect(() => {
    if (workPanelPresentationOwnerRef.current === activeSessionId) return;
    workPanelPresentationOwnerRef.current = activeSessionId;
    workPanelReservationRequest.current += 1;
    workPanelExitGeneration.current += 1;
    workPanelExitClosing.current = false;
    const open = ready && page !== "settings" && (workPanelOpen || subagentPanelOpen);
    instantPanelIntentRef.current = { owner: activeSessionId, open };
    setInstantSessionLayout(true);
    setInstantSessionWidths(true);
    setWorkPanelExiting(false);
    setPresentedWorkPanelOpen(open);
    setWorkPanelMaximized(false);
  }, [activeSessionId, ready, page, workPanelOpen, subagentPanelOpen,
    setPresentedWorkPanelOpen, setWorkPanelExiting]);

  // Width transitions resume after the destination has painted. Keep the panel
  // mount suppression separate so releasing it cannot replay work-panel-in.
  useEffect(() => {
    if (!instantSessionWidths) return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => setInstantSessionWidths(false));
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [activeSessionId, instantSessionWidths]);

  const togglePresentedWorkPanel = useCallback(() => {
    const store = useAppStore.getState();
    const ownsPresentation = workPanelPresentationOwnerRef.current === store.activeSessionId;
    if (ownsPresentation && workPanelExitingRef.current) {
      store.openWorkPanel();
      return;
    }
    // Close a visible subagent dock through the same path as Cmd/Ctrl+J.
    if (store.subagentPanel) {
      store.toggleWorkPanel();
      return;
    }
    // Prefer the visible presentation over a briefly stale session projection:
    // a second click on the same button must always collapse a panel the user
    // can currently see instead of routing through openWorkPanel again.
    if (store.workPanelOpen || (ownsPresentation && presentedWorkPanelRef.current)) {
      store.collapseWorkPanel();
      if (presentedWorkPanelRef.current && !workPanelExitingRef.current) {
        workPanelExitGeneration.current += 1;
        workPanelExitingRef.current = true;
        setWorkPanelExiting(true);
      }
      return;
    }
    store.openWorkPanel();
  }, []);

  const finishWorkPanelExit = useCallback((generation: number) => {
    if (generation !== workPanelExitGeneration.current) return;
    if (workPanelExitClosing.current) return;
    if (!workPanelExitingRef.current) return;
    workPanelExitClosing.current = true;
    const owner = workPanelPresentationOwnerRef.current;
    const request = ++workPanelReservationRequest.current;
    void commitWorkPanelPresentation({
      reservation: api.setWorkPanelReservation(0),
      isCurrent: () =>
        request === workPanelReservationRequest.current &&
        generation === workPanelExitGeneration.current &&
        owner === useAppStore.getState().activeSessionId,
      commit: () => {
        setPresentedWorkPanelOpen(false);
        setWorkPanelMaximized(false);
        setWorkPanelExiting(false);
        workPanelExitingRef.current = false;
        workPanelExitClosing.current = false;
        if (autoCollapsedSidebarRef.current) {
          autoCollapsedSidebarRef.current = false;
          setSidebarCollapsed(false);
        }
      },
    }).then((committed) => {
      // Reservation failed or was superseded — allow a later exit retry.
      if (!committed && owner === workPanelPresentationOwnerRef.current &&
          request === workPanelReservationRequest.current && generation === workPanelExitGeneration.current) {
        workPanelExitClosing.current = false;
      }
    });
  }, []);

  useEffect(() => {
    const shouldPresent =
      ready && page !== "settings" && (workPanelOpen || subagentPanelOpen);
    const request = ++workPanelReservationRequest.current;
    const instant = instantPanelIntentRef.current;
    if (instant && instant.owner === activeSessionId && instant.open === shouldPresent) {
      // This compatibility notification must not delay the destination layout.
      void api.setWorkPanelReservation(0).catch(() => undefined);
      return;
    }
    instantPanelIntentRef.current = undefined;
    setInstantSessionLayout(false);

    if (shouldPresent) {
      // The panel is an internal flex column. Keep the reservation seam
      // explicitly at zero so opening it can only reflow the existing client
      // area; it must never grow the native window before mounting.
      workPanelExitGeneration.current += 1;
      workPanelExitClosing.current = false;
      workPanelExitingRef.current = false;
      setWorkPanelExiting(false);
      void commitWorkPanelPresentation({
        reservation: api.setWorkPanelReservation(0),
        isCurrent: () => request === workPanelReservationRequest.current &&
          activeSessionId === useAppStore.getState().activeSessionId,
        commit: () => setPresentedWorkPanelOpen(shouldPresent),
      });
      return;
    }

    // Close: keep the dock mounted through work-panel-out. The zero
    // reservation is already native-window-neutral, so only the flex column
    // collapses and returns its space to MainChat.
    if (presentedWorkPanelRef.current || workPanelExitingRef.current) {
      if (presentedWorkPanelRef.current && !workPanelExitingRef.current) {
        workPanelExitGeneration.current += 1;
        workPanelExitingRef.current = true;
        setWorkPanelExiting(true);
      }
      return;
    }

    void commitWorkPanelPresentation({
      reservation: api.setWorkPanelReservation(0),
      isCurrent: () => request === workPanelReservationRequest.current &&
          activeSessionId === useAppStore.getState().activeSessionId,
      commit: () => setPresentedWorkPanelOpen(shouldPresent),
    });
  }, [activeSessionId, page, ready, subagentPanelOpen, workPanelOpen]);

  // Fallback if animationend is skipped (display:none mid-flight, etc.).
  useEffect(() => {
    if (!workPanelExiting) return;
    const generation = workPanelExitGeneration.current;
    const timer = window.setTimeout(() => {
      finishWorkPanelExit(generation);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [activeSessionId, workPanelExiting, finishWorkPanelExit]);

  // If the panel disappears without an exit commit (the active session closed
  // it, or the route changed), restore a sidebar this layout mechanism
  // collapsed — but never one the user collapsed manually.
  const previousWorkPanelOpen = useRef(workPanelVisible);
  useEffect(() => {
    if (
      previousWorkPanelOpen.current &&
      !workPanelVisible &&
      !presentedWorkPanelRef.current &&
      autoCollapsedSidebarRef.current
    ) {
      autoCollapsedSidebarRef.current = false;
      setSidebarCollapsed(false);
    }
    if (!workPanelOpen && !subagentPanelOpen) setWorkPanelMaximized(false);
    previousWorkPanelOpen.current = workPanelVisible;
  }, [workPanelVisible, workPanelOpen, subagentPanelOpen]);

  const runMenuCommand = useCallback(
    async (command: AppMenuCommand) => {
      try {
        const store = useAppStore.getState();
        switch (command) {
          case "newTask":
            if (workPanelMaximizedRef.current) setWorkPanelMaximized(false);
            await store.newSession();
            requestAnimationFrame(() =>
              document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus(),
            );
            break;
          case "openProject":
            await store.openProject();
            break;
          case "openSettings":
            store.setSettingsTab("general");
            break;
          case "openSearch":
            setSearchOpen(true);
            break;
          case "openCommandPalette":
            setSearchOpen(true);
            break;
          case "toggleSidebar":
            toggleSidebar();
            break;
          case "openHelp":
            store.setSettingsTab("about");
            break;
          case "openLogs":
            await api.openLogs();
            break;
          case "checkForUpdates": {
            const updateState = await api.updatesCheck();
            if (updateState.status === "up-to-date") {
              showToast(t("updates.upToDate"), { variant: "success" });
            }
            break;
          }
        }
      } catch (menuError) {
        showToast(
          menuError instanceof Error ? menuError.message : String(menuError),
          { variant: "error" },
        );
      }
    },
    [showToast, toggleSidebar],
  );

  useEffect(() => {
    const unsubscribe = api.onMenuCommand((command) => void runMenuCommand(command));
    return unsubscribe;
  }, [runMenuCommand]);

  useEffect(() => {
    // Fullscreen hides the macOS traffic lights; CSS shifts titlebar
    // controls left via this attribute.
    const off = api.onWindowFullScreen(({ fullScreen }) => {
      document.documentElement.dataset.fullscreen = fullScreen ? "true" : "false";
    });
    return off;
  }, []);

  useEffect(() => {
    const viewingSessionId = page === "chat" ? activeSessionId ?? null : null;
    void api
      .setNotificationViewingSession(viewingSessionId)
      .catch(() => undefined);
  }, [activeSessionId, page]);

  useEffect(() => {
    if (!ready) return;
    void refreshPluginThemes();
    // Enabling, disabling or uninstalling a plugin changes which themes exist.
    // Runtime `themes.upsert` / `themes.remove` also emit this event.
    return api.onPluginChanged(() => void refreshPluginThemes());
  }, [ready, refreshPluginThemes]);

  useEffect(() => {
    if (!ready) return;
    // Host-originated settings writes (plugin `app.setTheme`) must reach the
    // renderer store or the shell keeps painting the previous preference.
    return api.onSettingsChanged((patch) => {
      if (patch.theme === undefined) return;
      const current = useAppStore.getState().settings;
      if (!current) return;
      useAppStore.setState({
        settings: { ...current, theme: String(patch.theme) as typeof current.theme },
      });
    });
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    void useAppStore.getState().refreshPlugins();
    return api.onPluginChanged(() => void useAppStore.getState().refreshPlugins());
  }, [ready]);

  // Work panel views are filtered by activation scope, so opening a different
  // project changes the list as much as installing a plugin does.
  useEffect(() => {
    if (!ready) return;
    const refresh = () => void useAppStore.getState().refreshPluginViews();
    refresh();
    return api.onPluginChanged(refresh);
  }, [ready, projectPath]);

  useEffect(() => {
    const preference = settings?.theme ?? "system";
    const pluginTheme = preference.startsWith("plugin:")
      ? pluginThemes.find((entry) => entry.id === preference)
      : undefined;
    // A plugin theme whose provider was disabled or uninstalled falls back to
    // `system` instead of leaving the shell on a half-applied palette.
    const base: "system" | "light" | "dark" = pluginTheme
      ? pluginTheme.base
      : isThemeColorScheme(preference)
        ? preference
        : "system";

    let style = document.getElementById(PLUGIN_THEME_STYLE_ID) as HTMLStyleElement | null;
    if (pluginTheme) {
      if (!style) {
        style = document.createElement("style");
        style.id = PLUGIN_THEME_STYLE_ID;
        // Appended last so plugin overrides win over the base token sheet.
        document.head.append(style);
      }
      style.textContent = `${pluginTheme.css}\n${pluginTheme.variablesCss ?? ""}`;
      document.documentElement.dataset.pluginTheme = pluginTheme.id;
    } else {
      style?.remove();
      delete document.documentElement.dataset.pluginTheme;
    }

    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const resolvedTheme =
        base === "system" ? (mq.matches ? "light" : "dark") : base;
      document.documentElement.dataset.theme = resolvedTheme;
      // Read current choices here too: OS theme events can fire long after the
      // preference effect was installed, including after a color was changed.
      applyAppearanceColors(document.documentElement, useAppStore.getState().settings);
      // A contributed theme may name the native window background for this
      // palette. Deriving it here (rather than remembering an applied value) is
      // what restores the host default on a switch, a disable, or an uninstall:
      // the plugin theme is gone from the catalog, so there is nothing left to
      // pass and the host colour wins.
      void api
        .setWindowBackgroundColor(resolvedTheme, pluginTheme?.windowBackground?.[resolvedTheme])
        .catch(() => undefined);
    };
    apply();
    if (base !== "system") return;
    const onChange = () => apply();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [settings?.theme, pluginThemes]);

  useEffect(() => {
    applyAppearanceColors(document.documentElement, settings);
  }, [settings?.userMessageColor, settings?.shellColor]);

  // Global UI font: the Settings picker stores a CSS `font-family` stack in
  // `AppSettings.fontFamily`; absent means the built-in token stack.
  useEffect(() => {
    const root = document.documentElement;
    if (settings?.fontFamily) {
      root.style.setProperty("--font-sans", settings.fontFamily);
      root.style.setProperty("--font-composer", settings.fontFamily);
    } else {
      root.style.removeProperty("--font-sans");
      root.style.removeProperty("--font-composer");
    }
  }, [settings?.fontFamily]);

  // Global type scale: Settings persists a multiplier in
  // `AppSettings.fontScale`; the `--text-*` ramp multiplies from `--font-scale`.
  useEffect(() => {
    document.documentElement.style.setProperty(
      "--font-scale",
      String(resolveFontScale(settings ?? {})),
    );
  }, [settings?.fontScale, settings?.fontSize]);

  useEffect(() => {
    if (bootstrapStartedRef.current) return;
    bootstrapStartedRef.current = true;
    // A tray activation must win over bootstrap's initial draft/plan navigation.
    void bootstrap().finally(() => {
      void api.menuRendererReady().catch(() => undefined);
    });
  }, [bootstrap]);

  // The Host owns the prompt queue (D375); mirror it whenever the visible
  // session changes so a reload or a switch shows the durable entries.
  useEffect(() => {
    if (!activeSessionId) return;
    void useAppStore.getState().refreshQueuedPrompts(activeSessionId);
  }, [activeSessionId]);

  useEffect(() => {
    const offEvent = api.onAgentEvent(handleAgentEvent);
    const offQueueChanged = api.onAgentQueueChanged((event) =>
      useAppStore.getState().applyQueueChanged(event),
    );
    const offPlansChanged = api.onPlansChanged(handlePlansChanged);
    // Host-pushed toasts (plugin runtime etc.) are informational.
    const offToast = api.onToast((message) => showToast(message));
    // Agent-driven HTML preview: surface the browser tab when the agent
    // opens a workspace file in the embedded browser (BrowserPreview tool).
    const offPluginViewReveal = api.onPluginViewReveal((event) => {
      useAppStore.getState().revealPluginView(event);
    });
    const offBrowserPreview = subscribeBrowserPreview({
      onBrowserPreview: api.onBrowserPreview,
      getState: useAppStore.getState,
      onError: (error) => console.warn("Browser preview unavailable", error),
    });
    // Only the renderer can check live draft ownership for a probe or offer.
    const offComposerSuggestion = api.onPluginComposerSuggestion((event) => {
      if (event.kind === "clear") {
        composerSuggestion.clear({
          ...(event.pluginId ? { pluginId: event.pluginId } : {}),
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        });
        return;
      }
      const outcome = event.kind === "probe" ? composerSuggestion.probe(event) : composerSuggestion.offer(event);
      void api.pluginComposerSuggestionResult({
        requestId: event.requestId,
        shown: outcome.shown === true,
        ...("retained" in outcome && outcome.retained === true ? { retained: true } : {}),
        ...(outcome.shown ? {} : { reason: outcome.reason }),
      });
    });
    const offHostStatus = api.onHostStatus((status) => {
      if (status.archMismatch) setArchMismatch(status.archMismatch);
      if (status.ok) {
        setBackendDown(null);
        if (status.restarted) {
          composerSuggestion.clearRetained();
          showToast(t("status.restored"), { variant: "success" });
          void useAppStore.getState().refreshPlanCheckpoints();
        }
      } else {
        setBackendDown({
          fatal: status.fatal === true,
          component: status.component,
          message: status.message,
          schema: status.schema,
        });
        // A dead sidecar cannot finish the turn; unstick the composer.
        useAppStore.setState({ isRunning: false });
      }
    });
    const offNotificationChanged = api.onNotificationChanged((notification) => {
      // Native delivery belongs to Main, including when this renderer is suspended.
      useAppStore.getState().receiveNotification(notification);
    });
    const offReminder = api.onAssistantReminderDelivered(createReminderDeliveryHandler({
      publish: delivery => useAppStore.getState().receiveTranscriptDelivery(delivery),
      notify: (text, delivery) => {
        notifyAssistantChime("reminder", { isViewingSession: false });
        const isPlainReminder = delivery.message.id.startsWith("assistant-reminder:") && !text.startsWith("进展汇报");
        const reminderBody = text.replace(/^提醒[：:]\s*/, "").trim();
        const actions = [
          {
            label: t("assistantPanel.openAssistant"),
            onClick: async () => {
              await useAppStore.getState().selectSession(delivery.sessionId);
              useAppStore.getState().setPage("chat");
            },
          },
          ...(isPlainReminder && reminderBody ? [{
            label: t("assistantPanel.snooze10m"),
            onClick: async () => {
              const dueAt = new Date(Date.now() + 10 * 60_000).toISOString();
              await api.assistantReminder({
                action: "create",
                requestId: `toast-snooze:${delivery.message.id}:${Date.now()}`,
                text: reminderBody,
                dueAt,
              });
            },
          }] : []),
        ];
        // Read current display settings on delivery, including edits from another window.
        void api.getSettings().then(settings => {
          useAppStore.getState().showToast(reminderNotificationText(text, settings.assistantName), { actions });
        }, () => useAppStore.getState().showToast(reminderNotificationText(text), { actions }));
      },
    }));
    const offWatchdog = api.onSessionCollaborationWatchdog((alert) => {
      const store = useAppStore.getState();
      if (store.activeSessionId === alert.sessionId && document.hasFocus()) return;
      if (alert.kind === "waiting_permission") {
        notifyAssistantChime("approval", { isViewingSession: false });
      }
      const elapsed = formatWorkElapsed(alert.silentMs);
      const message = alert.kind === "waiting_permission"
        ? t("sessionCollaboration.watchdogPermission", { name: alert.title, elapsed })
        : alert.toolName
          ? t("sessionCollaboration.watchdogStalledTool", { name: alert.title, tool: alert.toolName, elapsed })
          : t("sessionCollaboration.watchdogStalled", { name: alert.title, elapsed });
      store.showToast(message, {
        variant: "warning",
        duration: 0,
        watchSessionId: alert.sessionId,
        actions: [
          {
            label: t("sessionCollaboration.overviewOpenSession"),
            onClick: async () => {
              await useAppStore.getState().selectSession(alert.sessionId);
              useAppStore.getState().setPage("chat");
            },
          },
          {
            label: t("sessionCollaboration.stopWork"),
            onClick: () => useAppStore.getState().abortSession(alert.sessionId),
          },
        ],
      });
    });
    const offSessionsChanged = api.onSessionsChanged((event) => {
      const store = useAppStore.getState();
      const refresh = refreshPluginSessionChange(event, store, composerSuggestion);
      if (refresh) {
        void refresh.catch((error) => showToast(
          error instanceof Error ? error.message : String(error),
          { variant: "error" },
        ));
        return;
      }
      if (event.sessionArchive) {
        const { sessionId, archived } = event.sessionArchive;
        if (archived) store.archiveSession(sessionId);
        else store.restoreSession(sessionId);
      }
      const revealImportedProjects =
        event.reason === "plugin.session.import" ||
        event.reason === "plugin.session.importBatch" ||
        event.reason === "session.collaboration";
      void store
        .refreshSessions(
          revealImportedProjects ? { revealImportedProjects: true } : undefined,
        )
        .then(async () => {
          if (event.projectPath) {
            await useAppStore.getState().openProjectPath(event.projectPath);
          } else if (event.projectPath === null && !event.selectSessionId) {
            await useAppStore.getState().clearProject();
          }
          if (event.selectSessionId) {
            await useAppStore.getState().selectSession(event.selectSessionId);
          }
        })
        .catch(() => undefined);
    });
    const offNotificationActivated = api.onNotificationActivated(
      ({ id, sessionId }) => {
        const store = useAppStore.getState();
        const matched = store.notifications.find((item) => item.id === id);
        if (matched) {
          void store.openNotification(id).catch((activationError) =>
            showToast(
              activationError instanceof Error
                ? activationError.message
                : String(activationError),
              { variant: "error" },
            ),
          );
        } else if (sessionId) {
          void store.selectSession(sessionId).catch((activationError) =>
            showToast(
              activationError instanceof Error
                ? activationError.message
                : String(activationError),
              { variant: "error" },
            ),
          );
        }
      },
    );
    const onKey = (e: KeyboardEvent) => {
      const modifierOnly = MODIFIER_ONLY_KEYS.has(e.key);
      if (modifierOnly || e.isComposing || e.keyCode === 229) return;
      const shortcut = KEYBOARD_SHORTCUTS.find((candidate) =>
        keybindingMatchesEvent(
          resolveKeybinding(
            candidate,
            settings?.keybindings,
            platform as ShortcutPlatform,
          ),
          e,
          platform as ShortcutPlatform,
        ),
      );
      if (!shortcut) {
        const pluginShortcut = plugins
          .filter((plugin) => isActiveInProject(plugin, projectPath))
          .flatMap((plugin) =>
            (plugin.settings ?? []).map((setting) => ({ plugin, setting })),
          )
          .find(
            ({ setting }) =>
              setting.type === "shortcut" &&
              typeof setting.command === "string" &&
              keybindingMatchesEvent(
                String(setting.value ?? setting.default ?? ""),
                e,
                platform as ShortcutPlatform,
              ),
          );
        if (!pluginShortcut) return;
        e.preventDefault();
        void api.executeCommand(pluginShortcut.setting.command!);
        return;
      }
      if (e.repeat && shortcut.id === "toggleAlwaysOnTop") {
        e.preventDefault();
        return;
      }
      if (
        e.repeat &&
        (shortcut.id === "navigateBack" || shortcut.id === "navigateForward")
      ) {
        return;
      }
      e.preventDefault();

      const runShortcut = (id: KeyboardShortcutId) => {
        switch (id) {
          case "navigateBack":
            useAppStore.getState().navBack();
            break;
          case "navigateForward":
            useAppStore.getState().navForward();
            break;
          case "newTask":
          case "openProject":
          case "openSettings":
            void runMenuCommand(id);
            break;
          case "openSearch":
            setSearchOpen(true);
            break;
          case "openCommandPalette":
            setSearchOpen(true);
            break;
          case "openPluginLauncher":
            void api.togglePluginLauncher();
            break;
          case "toggleSidebar":
            toggleSidebar();
            break;
          case "openWorkPanel":
            if (useAppStore.getState().page !== "settings") {
              useAppStore.getState().toggleWorkPanel();
            }
            break;
          case "abort":
            void abort();
            break;
          case "toggleWindow":
            // The same native action the menu item runs (D438): hide the window
            // the user is looking at, or bring it back. The window's own close
            // button stays the only path into the close behaviour.
            void api.nativeMenuAction("toggleMainWindow");
            break;
          case "toggleAlwaysOnTop":
            void api.windowControl("toggleAlwaysOnTop").then((state) => {
              showToast(t(state.alwaysOnTop ? "window.pinned" : "window.unpinned"));
            }).catch((error) => showToast(String(error), { variant: "error" }));
            break;
          case "resetZoom":
          case "zoomIn":
          case "zoomOut":
          case "toggleFullScreen":
            void api.nativeMenuAction(id);
            break;
        }
      };
      runShortcut(shortcut.id);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      offEvent();
      offQueueChanged();
      offPlansChanged();
      offToast();
      offPluginViewReveal();
      offBrowserPreview();
      offComposerSuggestion();
      offHostStatus();
      offNotificationChanged();
      offReminder();
      offWatchdog();
      offSessionsChanged();
      offNotificationActivated();
      window.removeEventListener("keydown", onKey);
    };
  }, [
    bootstrap,
    handleAgentEvent,
    handlePlansChanged,
    showToast,
    abort,
    t,
    platform,
    runMenuCommand,
    plugins,
    projectPath,
    settings?.keybindings,
    toggleSidebar,
  ]);

  useEffect(() => installRendererApi(), []);

  useEffect(() => {
    if (!ready) return;

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const minMs = reduceMotion ? 0 : 420;
    const exitMs = reduceMotion ? 0 : 280;
    const wait = Math.max(
      0,
      minMs - (performance.now() - splashStartedAt.current),
    );

    let cancelled = false;
    let endTimer: number | undefined;
    const startTimer = window.setTimeout(() => {
      if (cancelled) return;
      if (exitMs === 0) {
        setSplashPhase("done");
        return;
      }
      setSplashPhase("exiting");
      endTimer = window.setTimeout(() => {
        if (!cancelled) setSplashPhase("done");
      }, exitMs);
    }, wait);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      if (endTimer !== undefined) window.clearTimeout(endTimer);
    };
  }, [ready]);

  const showSplash = splashPhase !== "done";
  const splash = showSplash ? (
    <StartupSplash exiting={splashPhase === "exiting"} />
  ) : null;

  const shortcutPlatform = platform as ShortcutPlatform;
  const toggleSidebarShortcut = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "toggleSidebar",
  );
  const sidebarToggleShortcut = toggleSidebarShortcut
    ? keybindingDisplayParts(
        resolveKeybinding(
          toggleSidebarShortcut,
          settings?.keybindings,
          shortcutPlatform,
        ),
        shortcutPlatform,
      ).join(shortcutPlatform === "darwin" ? "" : "+")
    : "";
  const toggleWorkPanelShortcutDefinition = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "openWorkPanel",
  );
  const workPanelToggleShortcut = toggleWorkPanelShortcutDefinition
    ? keybindingDisplayParts(
        resolveKeybinding(
          toggleWorkPanelShortcutDefinition,
          settings?.keybindings,
          shortcutPlatform,
        ),
        shortcutPlatform,
      ).join(shortcutPlatform === "darwin" ? "" : "+")
    : "";
  const workPanelToggleLabel = t(presentedWorkPanelOpen ? "nav.hideWorkPanel" : "nav.showWorkPanel");
  const workPanelToggleTooltip = workPanelToggleShortcut
    ? `${workPanelToggleLabel} ${workPanelToggleShortcut}`
    : workPanelToggleLabel;


  const sidebarWidthMax = sidebarWidthBudget({
    containerWidth: shellWidth,
    workPanelOpen: workPanelVisible || (!showingPluginPage && presentedWorkPanelOpen),
    workPanelWidth,
    workPanelMaximized: renderedWorkPanelMaximized,
  });

  return {
    t,
    ready,
    page,
    activeSessionId,
    subagentPanel,
    subagentPanelOpen,
    closeSubagentPanel,
    workPanelOpen,
    searchOpen,
    setSearchOpen,
    sidebarCollapsed,
    setSidebarCollapsed,
    sidebarEntering,
    sidebarExiting,
    sidebarTransferMainWidth,
    sidebarWidth,
    sidebarWidthMax,
    handleSidebarWidthChange,
    handleSidebarWidthCommit,
    handleSidebarResizeCollapse,
    toggleSidebar,
    reopenSidebar,
    autoCollapseSidebar,
    appShellRef,
    shellWidth,
    workPanelWidth,
    runMenuCommand,
    handleSidebarAnimationEnd,
    presentedWorkPanelOpen: !showingPluginPage && presentedWorkPanelOpen,
    instantSessionLayout,
    instantSessionWidths,
    workPanelExiting: !showingPluginPage && workPanelExiting,
    workPanelExitGeneration,
    finishWorkPanelExit,
    togglePresentedWorkPanel,
    workPanelMaximized: renderedWorkPanelMaximized,
    toggleWorkPanelMaximize,
    backendDown,
    archMismatch,
    setArchMismatch,
    showSplash,
    splash,
    sidebarToggleShortcut,
    workPanelToggleTooltip,
  };
}
