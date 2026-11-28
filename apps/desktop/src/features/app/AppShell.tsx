import { type CSSProperties, lazy, type ReactNode, Suspense, useEffect, useLayoutEffect } from "react";
import { ChatSurface } from "../../components/ChatSurface";
import { ConversationTopbar } from "../../components/ConversationTopbar";
import { ExtensionPromptHost } from "../../components/ExtensionPromptDialog";
import { IconPanel } from "../../components/icons";
import { ProjectCreateDialog } from "../../components/ProjectCreateDialog";
import { SearchDialog } from "../../components/SearchDialog";
import { Sidebar } from "../../components/Sidebar";
import { SideAskPanel } from "../../components/SideAskPanel";
import { ToastHost } from "../../components/Toast";
import { WallpaperBackground } from "../../components/WallpaperBackground";
import { UpdateBanner } from "../../components/UpdateBanner";
import { cx, TooltipButton } from "../../components/ui";
import { WindowControls } from "../../components/WindowControls";
import { WorkPanel } from "../../components/workpanel/WorkPanel";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { CollapsedTitlebarActions, RoutePending } from "./chrome";
import { useAppShellRuntime } from "./useAppShellRuntime";

const SettingsPage = lazy(() =>
  import("../../pages/SettingsPage").then((module) => ({
    default: module.SettingsPage,
  })),
);
const PullRequestsPage = lazy(() =>
  import("../../pages/PullRequestsPage").then((module) => ({
    default: module.PullRequestsPage,
  })),
);
const ScheduledPage = lazy(() =>
  import("../../pages/ScheduledPage").then((module) => ({
    default: module.ScheduledPage,
  })),
);

export function AppShell() {
  const {
    t,
    ready,
    page,
    activeSessionId,
    subagentPanel,
    subagentPanelOpen,
    searchOpen,
    setSearchOpen,
    sidebarCollapsed,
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
    runMenuCommand,
    handleSidebarAnimationEnd,
    presentedWorkPanelOpen,
    instantSessionLayout,
    instantSessionWidths,
    workPanelExiting,
    workPanelExitGeneration,
    finishWorkPanelExit,
    togglePresentedWorkPanel,
    workPanelMaximized,
    toggleWorkPanelMaximize,
    backendDown,
    archMismatch,
    setArchMismatch,
    showSplash,
    splash,
    sidebarToggleShortcut,
    workPanelToggleTooltip,
  } = useAppShellRuntime();

  // The window controls hold the right edge while the dock is closed, so chat
  // chrome inset flips when the dock mounts or unmounts. Inset cannot follow
  // that split: the dock animates, and the frame before it unmounts still draws
  // with the old inset, which is what made the workspace toggle jump to the
  // window controls and snap back. Publish the measured gap instead and let the
  // rule below subtract it, so the toggle moves with the dock frame by frame.
  useLayoutEffect(() => {
    const shell = appShellRef.current;
    const mainPane = shell?.querySelector<HTMLElement>(":scope > .main-pane");
    if (!shell || !mainPane) return;
    const updateChromeSpace = () => {
      // Measure the animated layout, including the dock's final exit frame.
      const space = Math.max(
        0,
        shell.getBoundingClientRect().right - mainPane.getBoundingClientRect().right,
      );
      mainPane.style.setProperty("--main-pane-right-space", `${space}px`);
    };
    updateChromeSpace();
    const observer = new ResizeObserver(updateChromeSpace);
    observer.observe(shell);
    observer.observe(mainPane);
    return () => {
      observer.disconnect();
      mainPane.style.removeProperty("--main-pane-right-space");
    };
  }, [appShellRef, ready, page, workPanelMaximized]);

  const workPanelToggle = (
    <TooltipButton
      type="button"
      // Closing slides the toggle with the dock, out from under a pointer that
      // has not moved. Chromium keeps :hover on the old hit target until the
      // next mouse event, so the hover wash would stay under the cursor for
      // the whole exit. Mark the departure and suppress the wash.
      className={cx(
        "app-work-panel-toggle no-drag",
        workPanelExiting && "is-yielding",
      )}
      tooltip={workPanelToggleTooltip}
      ariaLabel={workPanelToggleTooltip}
      aria-pressed={presentedWorkPanelOpen}
      disabled={!activeSessionId && !presentedWorkPanelOpen && !workPanelExiting}
      onClick={togglePresentedWorkPanel}
    >
      <IconPanel size={15} />
    </TooltipButton>
  );

  // Compatibility for a restored/externally supplied legacy page value.
  useEffect(() => {
    if (page === "plugins") useAppStore.getState().setPage("plugins", { record: false });
  }, [page]);

  let shell: ReactNode = null;
  if (ready) {
    if (page === "settings" || page === "plugins") {
      shell = (
        <>
          <Suspense fallback={<RoutePending />}>
            {page === "plugins" ? <RoutePending /> : <SettingsPage />}
          </Suspense>
          <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />
          <ToastHost />
          <ExtensionPromptHost />
          <UpdateBanner />
        </>
      );
    } else {
      shell = (
        <>
          {!sidebarCollapsed || sidebarExiting ? (
            <Sidebar
              className={cx(sidebarEntering && "is-entering", sidebarExiting && "is-exiting")}
              onAnimationEnd={handleSidebarAnimationEnd}
              onToggleSidebar={toggleSidebar}
              onNewTask={() => void runMenuCommand("newTask")}
              onOpenSearch={() => setSearchOpen(true)}
              sidebarToggleShortcut={sidebarToggleShortcut}
              sidebarWidth={sidebarWidth}
              widthMax={sidebarWidthMax}
              onWidthChange={handleSidebarWidthChange}
              onWidthCommit={handleSidebarWidthCommit}
              onResizeCollapse={handleSidebarResizeCollapse}
            />
          ) : null}

          {workPanelMaximized && (
            /* MainChat is absent; the panel header owns dragging while this
               pass-through row keeps the shell controls available. */
            <div
              className={cx(
                "window-chrome-row",
                !sidebarCollapsed && "sidebar-expanded",
              )}
            >
              {sidebarCollapsed && (
                <CollapsedTitlebarActions
                  onToggleSidebar={toggleSidebar}
                  sidebarToggleShortcut={sidebarToggleShortcut}
                />
              )}
              <div className="window-chrome-drag" aria-hidden />
            </div>
          )}

          {!workPanelMaximized && (
          <section className="main-pane">
            {page === "chat" ? (
              <ConversationTopbar
                sidebarCollapsed={sidebarCollapsed}
                workPanelOpen={presentedWorkPanelOpen}
                onToggleSidebar={toggleSidebar}
              />
            ) : (
              <div
                className={cx(
                  "main-titlebar",
                  presentedWorkPanelOpen && "work-panel-open",
                )}
              >
                {sidebarCollapsed && (
                  <div className="main-titlebar-left no-drag">
                    <CollapsedTitlebarActions
                      onToggleSidebar={reopenSidebar}
                      sidebarToggleShortcut={sidebarToggleShortcut}
                    />
                  </div>
                )}
              </div>
            )}
            <SideAskPanel />
            <UpdateBanner />

            {backendDown && (
              <div
                className={`backend-banner no-drag ${backendDown.fatal ? "fatal" : "warn"}`}
                role="status"
              >
                <span className="backend-dot" aria-hidden />
                <span>
                  {backendDown.fatal
                    ? backendDown.message === "GLIBC_UNSUPPORTED"
                      ? t("status.unsupportedGlibc")
                      : backendDown.message === "DB_SCHEMA_TOO_NEW"
                        ? t("status.dbSchemaTooNew", {
                            found: backendDown.schema?.found ?? "?",
                            supported: backendDown.schema?.supported ?? "?",
                          })
                        : t("status.fatal")
                    : t("status.restarting")}
                </span>
                {backendDown.fatal && (
                  <button
                    type="button"
                    className="backend-action"
                    onClick={() => void api.openLogs()}
                  >
                    {t("status.openLogs")}
                  </button>
                )}
              </div>
            )}

            {archMismatch && (
              <div className="backend-banner no-drag warn" role="status">
                <span className="backend-dot" aria-hidden />
                <span>
                  {t("status.archMismatch", {
                    buildArch: t(
                      `status.archNames.${archMismatch.platform}.${archMismatch.processArch}`,
                      { defaultValue: archMismatch.processArch },
                    ),
                    machineArch: t(
                      `status.archNames.${archMismatch.platform}.${archMismatch.machineArch}`,
                      { defaultValue: archMismatch.machineArch },
                    ),
                  })}
                </span>
                <button
                  type="button"
                  className="backend-action"
                  onClick={() => setArchMismatch(null)}
                >
                  {t("status.dismissArchMismatch")}
                </button>
              </div>
            )}

            {workPanelToggle}
            <Suspense fallback={<RoutePending />}>
              {page === "pulls" ? (
                <div className="route-surface route-page">
                  <PullRequestsPage />
                </div>
              ) : page === "scheduled" ? (
                <div className="route-surface route-page">
                  <ScheduledPage />
                </div>
              ) : (
                <ChatSurface />
              )}
            </Suspense>
          </section>
          )}

          {(presentedWorkPanelOpen || workPanelExiting) && (
            <WorkPanel
              panelBlocked={searchOpen}
              exiting={workPanelExiting}
              onExitAnimationEnd={() =>
                finishWorkPanelExit(workPanelExitGeneration.current)
              }
              subagentPanel={subagentPanelOpen ? subagentPanel : null}
              containerWidth={shellWidth}
              sidebarWidth={sidebarWidth}
              sidebarCollapsed={sidebarCollapsed}
              sidebarExiting={sidebarExiting}
              onAutoCollapseSidebar={autoCollapseSidebar}
              maximized={workPanelMaximized}
              onClose={togglePresentedWorkPanel}
              onToggleMaximize={toggleWorkPanelMaximize}
              headerActions={workPanelMaximized ? workPanelToggle : undefined}
            />
          )}


          <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />
          <ToastHost />
          <ExtensionPromptHost />
        </>
      );
    }
  }

  return (
    <div
      ref={appShellRef}
      className={cx(
        "app-shell",
        instantSessionLayout && "session-layout-instant",
        instantSessionWidths && "session-width-instant",
        !ready && "app-shell-boot",
        page === "settings" && ready && "settings-mode",
        sidebarCollapsed && "sidebar-collapsed",
        sidebarTransferMainWidth !== null && (sidebarEntering || sidebarExiting) &&
          presentedWorkPanelOpen && !workPanelExiting && !workPanelMaximized && "sidebar-space-transfer",
        workPanelMaximized && "work-panel-maximized",
        showSplash && "is-booting",
      )}
      style={{
        "--ds-sidebar-width": `${sidebarWidth}px`,
        "--sidebar-transfer-main-width": sidebarTransferMainWidth === null ? undefined : `${sidebarTransferMainWidth}px`,
      } as CSSProperties}
      {...(workPanelMaximized ? { "data-work-panel-maximized": "true" } : {})}
    >
      <WallpaperBackground />
      {shell}
      {/* Outside pane stacking; skip splash so the band cannot cover boot chrome. */}
      {ready && !showSplash && <WindowControls />}
      <ProjectCreateDialog />
      {splash}
    </div>
  );
}
