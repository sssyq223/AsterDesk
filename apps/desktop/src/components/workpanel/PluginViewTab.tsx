import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { IconPlug } from "../icons";
import { WorkTabEmpty } from "./WorkTabEmpty";
import { guestBounds } from "../../lib/guest-bounds";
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
  sessionId,
  tabId,
  location,
}: {
  pluginId: string;
  viewId: string;
  title: string;
  icon?: string;
  blocked?: boolean;
  sessionId?: string;
  tabId?: string;
  location?: string;
}) {
  const { t } = useTranslation();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  const latestLocationRef = useRef(location);
  latestLocationRef.current = location;
  // Browser URL changes already happened in the guest; do not reopen chrome.
  const openLocationKey = pluginId === "pi.browser" && viewId === "browser" ? undefined : location;

  // Create the view, and re-create it whenever the plugin's lifecycle changed
  // underneath us: a crash, a development reload, or a re-enable all destroy
  // the previous web contents while this tab stays open.
  useEffect(() => {
    let current = true;
    const open = () => {
      const location = latestLocationRef.current;
      void api.pluginViewOpen(pluginId, viewId, { sessionId, tabId, location }).then(
        () => {
          if (current) setFailed(false);
        },
        () => {
          if (current) setFailed(true);
        },
      );
    };
    open();
    const off = api.onPluginChanged((event) => {
      if (event?.pluginId && event.pluginId !== pluginId) return;
      open();
    });
    return () => {
      current = false;
      off();
      // A resource/session switch or collapse is not a permanent tab close.
      // Guest eviction is bounded by BrowserPane's LRU; explicit close owns disposal.
    };
  }, [pluginId, viewId, sessionId, tabId, openLocationKey]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || failed) return;
    void api.pluginViewSetVisible(pluginId, viewId, !blocked, sessionId, tabId);
    return () => {
      void api.pluginViewSetVisible(pluginId, viewId, false, sessionId, tabId);
    };
  }, [pluginId, viewId, blocked, failed, sessionId, tabId]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || failed) return;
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
        const edgeInset = readResizeHandleInset();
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
  }, [pluginId, viewId, failed]);

  if (failed) {
    return (
      <div className="work-plugin-view">
        <WorkTabEmpty
          icon={pluginViewIcon(icon) ?? IconPlug}
          title={title}
          body={t("panel.pluginView.failed")}
        />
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
      />
    </div>
  );
}
