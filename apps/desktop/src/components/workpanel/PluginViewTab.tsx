import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserTabDirectoryEntry, PluginViewScope } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { IconPlug } from "../icons";
import { WorkTabEmpty } from "./WorkTabEmpty";
import { guestBounds } from "../../lib/guest-bounds";
import type { WorkPanelTab } from "../../lib/work-panel-tabs";

// Receipts follow the retained tab across remounts without keeping closed tabs alive.
const handledReveals = new WeakSet<NonNullable<WorkPanelTab["openRequest"]>>();

/**
 * Height of the floating shell control row that overlaps the dock while it is
 * maximized. A native view cannot be layered under DOM content, so the guest is
 * pulled down by this much to keep those controls clickable.
 */
function readChromeHeight(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(
    "--ds-toolbar-height",
  );
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Width the native guest must leave free along the dock's leading edge.
 *
 * `.work-panel-resize` is positioned at `left: -5px` with a 10px width, so half
 * of it overlaps the dock and half hangs outside. Anything wider than that band
 * would carve a visible notch out of the page, so the inset is measured from
 * the live element and capped at its own width.
 */
function readResizeHandleInset(): number {
  const handle = document.querySelector(".work-panel-resize");
  if (!handle) return 0;
  const rect = handle.getBoundingClientRect();
  if (!rect.width) return 0;
  // Only the part that overlaps the surface needs to be reclaimed.
  const panel = handle.parentElement?.getBoundingClientRect();
  if (!panel) return 0;
  const overlap = rect.right - panel.left;
  return overlap > 0 ? Math.min(overlap, rect.width) : 0;
}

/**
 * A plugin-contributed work panel view (ADR 0104).
 *
 * The surface itself is a main-process `WebContentsView`, the same isolated
 * page a `ui.panel` window hosts; this component renders nothing into it. It
 * measures the placeholder rect and drives visibility. The view composites
 * above renderer content, so a panel-wide blocking overlay still hides it.
 * The work-panel menu temporarily blocks the active view while open, which
 * keeps the menu inside the dock without changing plugin bounds or pushing the
 * plugin body down.
 */
export function PluginViewTab({
  pluginId,
  viewId,
  title,
  icon,
  blocked = false,
  standalone = false,
  scope = "global",
  pageKey,
  sessionId,
  tabId,
  location,
  openRequest,
  browserTabs,
}: {
  pluginId: string;
  viewId: string;
  title: string;
  icon?: string;
  blocked?: boolean;
  standalone?: boolean;
  scope?: PluginViewScope;
  pageKey: string | null;
  sessionId?: string;
  tabId?: string;
  location?: string;
  openRequest?: WorkPanelTab["openRequest"];
  browserTabs?: BrowserTabDirectoryEntry[];
}) {
  const { t } = useTranslation();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // A successful reload creates a new surface even when the page key is unchanged.
  const [opened, setOpened] = useState<{ page: string } | undefined>(undefined);
  const unavailable = pageKey === null;
  // Rebind the DOM guest owner even when two chats share a project page.
  // Global views (including browser chrome) retain their existing reopen behavior.
  const page = scope === "global" ? sessionId : pageKey;
  const ready = !unavailable && !failed && ((scope === "global" && !standalone) || opened?.page === pageKey);
  const sharedPage = useRef<string | null>(null);
  const latestLocationRef = useRef(location);
  latestLocationRef.current = location;
  const isBrowser = pluginId === "pi.browser" && viewId === "browser";
  const directory = isBrowser ? browserTabs : undefined;
  const latestBrowserTabsRef = useRef(directory);
  latestBrowserTabsRef.current = directory;
  // Compare directory values, not array identities, so unrelated renders do not reopen.
  const browserTabsKey = JSON.stringify(directory);
  // Browser URL changes already happened in the guest; do not navigate or reload.
  const openLocationKey = isBrowser ? undefined : location;
  const openRequestId = openRequest?.id;

  // Only a completed open can be reused. A pending request still belongs to
  // the previous conversation and may fail if that conversation disappears.
  const sharedKey = scope === "project" && !unavailable
    ? JSON.stringify([pluginId, viewId, page, tabId, openLocationKey, openRequestId]) : null;

  // Create the view, and re-create it whenever the plugin's lifecycle changed
  // underneath us: a crash, a development reload, or a re-enable all destroy
  // the previous web contents while this tab stays open.
  useEffect(() => {
    if (unavailable) {
      sharedPage.current = null;
      return;
    }
    let generation = 0;
    const open = () => {
      const request = ++generation;
      sharedPage.current = null;
      const pending = openRequest && !handledReveals.has(openRequest);
      const location = !isBrowser && openRequest && !pending ? undefined : latestLocationRef.current;
      if (scope !== "global" || standalone) setOpened(undefined);
      void api.pluginViewOpen(pluginId, viewId, {
        sessionId, tabId, location,
        ...(pending && !isBrowser ? { openRequestId } : {}),
        ...(isBrowser ? { browserTabs: latestBrowserTabsRef.current } : {}),
      }).then(
        () => {
          // A tab can be hidden or unmounted before main acknowledges it.
          if (openRequest) handledReveals.add(openRequest);
          if (generation !== request) return;
          sharedPage.current = sharedKey;
          setFailed(false);
          if (standalone && pageKey) setOpened({ page: pageKey });
          else if (scope !== "global" && page) setOpened({ page });
        },
        () => {
          if (generation === request) setFailed(true);
        },
      );
    };
    if (!sharedKey || sharedPage.current !== sharedKey) open();
    const off = api.onPluginChanged((event) => {
      if (event?.pluginId && event.pluginId !== pluginId) return;
      open();
    });
    return () => {
      generation++;
      off();
      // A resource/session switch or collapse is not a permanent tab close.
      // Guest eviction is bounded by BrowserPane's LRU; explicit close owns disposal.
    };
  }, [pluginId, viewId, scope, page, unavailable, sessionId, tabId, openLocationKey, openRequest, openRequestId, sharedKey, isBrowser, browserTabsKey, standalone, attempt, pageKey]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !ready) return;
    let current = true;
    void api.pluginViewSetVisible(pluginId, viewId, !blocked, sessionId, tabId).catch(() => {
      if (!current) return;
      sharedPage.current = null;
      setFailed(true);
    });
    return () => {
      current = false;
      void api.pluginViewSetVisible(pluginId, viewId, false, sessionId, tabId)
        .catch(() => console.warn("Failed to hide plugin view"));
    };
  }, [pluginId, viewId, blocked, ready, sessionId, tabId, opened]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || failed || unavailable || (standalone && !ready)) return;
    let frame = 0;
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = surface.getBoundingClientRect();
        // A native view is painted above the DOM, so any shell control that
        // overlaps it becomes unclickable. That is what made a maximized browser
        // tab feel frozen: the pass-through chrome row sits at the top of the
        // window and the guest covered it. The guest is pulled below that row.
        //
        // The same failure hides the panel's resize handle, which sits at
        // `left: -5px` on the dock: it is a DOM node underneath this view, so a
        // guest flush with the dock edge swallows every hover and the splitter
        // stops responding. Both insets are applied below.
        const chromeInset = document.querySelector(".app-shell[data-work-panel-maximized]")
          ? readChromeHeight()
          : 0;
        const edgeInset = standalone ? 0 : readResizeHandleInset();
        void api.pluginViewSetBounds(
          guestBounds({
            rect: {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            },
            chromeHeight: chromeInset,
            leadingInset: edgeInset,
          }),
        );
      });
    };
    // Compositor-only dock motion does not resize this placeholder. Reconcile
    // native coordinates once more after it settles, not on every frame.
    const panel = surface.closest(".work-panel");
    panel?.addEventListener("animationend", report);
    const observer = new ResizeObserver(report);
    observer.observe(surface);
    window.addEventListener("resize", report);
    report();
    return () => {
      observer.disconnect();
      panel?.removeEventListener("animationend", report);
      window.removeEventListener("resize", report);
      cancelAnimationFrame(frame);
    };
  }, [pluginId, viewId, failed, unavailable, standalone, ready, opened]);

  if (failed || unavailable) {
    return (
      <div className="work-plugin-view">
        <WorkTabEmpty
          icon={pluginViewIcon(icon) ?? IconPlug}
          title={title}
          body={unavailable
            ? t(scope === "project" ? "settings.selectProjectFirst" : "errors.noActiveSession")
            : t("panel.pluginView.failed")}
        >
          {standalone && !unavailable && (
            <button type="button" className="btn" onClick={() => setAttempt(value => value + 1)}>
              {t("nav.pluginPageRetry")}
            </button>
          )}
        </WorkTabEmpty>
      </div>
    );
  }

  return (
    <div className="work-plugin-view">
      <div
        ref={surfaceRef}
        className="work-plugin-view-surface"
        data-guest-session={sessionId ?? ""}
        data-guest-tab={tabId ?? ""}
        data-guest-blocked={standalone && (blocked || !ready) ? "true" : undefined}
      />
    </div>
  );
}
