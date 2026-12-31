import { useEffect } from "react";
import { IPC } from "@asterdesk/shared/protocol";
import type { WorkPanelGuestSnapshot } from "../../../electron/shared/work-panel-guests";
import { sameWorkPanelGuestOwner, type WorkPanelGuestOwner } from "../../../electron/shared/work-panel-guests";

/** Window during which a returning dock keeps painting the page it came back with. */
const RESTORE_GRACE_MS = 1500;

let started = false;
/** Document lifetime, deliberately independent of React tab/session/StrictMode lifetimes. */
export function startWorkPanelGuestHost(): void {
  const bridge = window.piDesktop;
  if (started || !bridge || bridge.workPanelGuestBackend !== "webview") return;
  started = true;
  const host = document.createElement("div");
  host.id = "work-panel-guest-host";
  Object.assign(host.style, { position: "fixed", inset: "0", zIndex: "21", pointerEvents: "none" });
  document.body.append(host);
  const elements = new Map<string, HTMLElement>();
  let revision = -1;
  let snapshot: WorkPanelGuestSnapshot = { revision: -1, guests: [] };
  let frame = 0;
  let managed = false;
  let observed: Element | null = null;
  /** Last dock frame that could actually hold guests; see syncPresentation. */
  let dockFrame: string | null = null;
  let dockOpacity = "1";
  /** Whether the dock is on screen; gates the restore grace window. */
  let dockPresented = true;
  /** Guests the dock was painting while it was last on screen. */
  const paintedBefore = new Set<string>();
  let restoreUntil = 0;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  let lastOwner: WorkPanelGuestOwner | undefined;
  /** Last non-empty guest geometry; main drops the hole with the panel. */
  const retained = new Map<string, WorkPanelGuestSnapshot["guests"][number]["bounds"]>();

  /**
   * Geometry of one guest. Main drops the browser hole whenever the panel
   * leaves, so its bounds can be empty while the page is still fully painted;
   * shrinking the element to that rect re-throttles the paint surface.
   */
  const geometryOf = (guest: WorkPanelGuestSnapshot["guests"][number]) =>
    guest.bounds.width > 0 && guest.bounds.height > 0
      ? guest.bounds
      : retained.get(guest.id) ?? guest.bounds;

  // Layout geometry stays main-owned. Only the local dock clip and opacity are
  // sampled during motion: no IPC round trip and no guest viewport resize.
  const syncPresentation = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    const page = document.querySelector<HTMLElement>(".plugin-page");
    const panel = page ?? document.querySelector<HTMLElement>(".work-panel");
    const viewport = panel?.querySelector(page ? ".work-plugin-view-surface" : ".work-panel-viewport");
    managed ||= Boolean(document.querySelector(".app-shell"));
    if (observed !== viewport) {
      observer.disconnect();
      observed = viewport ?? null;
      if (observed) observer.observe(observed);
    }
    const rect = viewport?.getBoundingClientRect();
    const surface = page ? page.querySelector<HTMLElement>(".work-plugin-view-surface")
      : viewport?.querySelector<HTMLElement>(".work-plugin-view-surface");
    const owner = surface?.dataset.guestTab && surface.dataset.guestBlocked !== "true"
      ? { sessionId: surface.dataset.guestSession || null, tabId: surface.dataset.guestTab }
      : undefined;
    const opacity = panel ? Number(getComputedStyle(panel).opacity) : 0;
    const moving = Boolean(panel?.getAnimations().some(animation => animation.playState !== "finished" && animation.playState !== "idle"));
    const framed = Boolean(rect && rect.width > 0 && rect.height > 0);
    const presented = !managed || (framed && opacity > 0);
    if (!presented || !sameWorkPanelGuestOwner(owner, lastOwner)) {
      clearTimeout(restoreTimer);
      restoreTimer = undefined;
      restoreUntil = 0;
    }
    if (presented && !dockPresented && owner && sameWorkPanelGuestOwner(owner, lastOwner)) {
      restoreUntil = performance.now() + RESTORE_GRACE_MS;
      restoreTimer = setTimeout(() => {
        restoreTimer = undefined;
        restoreUntil = 0;
        syncPresentation();
      }, RESTORE_GRACE_MS);
    }
    // Keep the last shown owner across collapse, never across another body/tab.
    if (presented) lastOwner = owner;
    dockPresented = presented;
    const interactive = presented && (!managed || (!moving && panel?.dataset.exiting !== "true"));
    // Keep the last dock frame that could hold guests. Main drops the hole when
    // the panel leaves, so a missing rect must not collapse the clip to zero
    // area: any geometry change makes Chromium re-throttle the guests, and the
    // host opacity below already hides the whole dock.
    if (managed && rect && framed) {
      dockFrame = `inset(${Math.max(0, rect.top)}px ${Math.max(0, innerWidth - rect.right)}px ${Math.max(0, innerHeight - rect.bottom)}px ${Math.max(0, rect.left)}px)`;
      dockOpacity = String(opacity);
    }
    host.style.clipPath = managed ? (dockFrame ?? "inset(0px 100% 100% 0px)") : "none";
    host.style.opacity = managed ? (presented ? dockOpacity : "0") : "1";
    for (const guest of snapshot.guests) {
      const element = elements.get(guest.id);
      if (!element) continue;
      // An attached guest must never leave the compositor's surface set: main
      // reports invisible while the panel is gone, and one hidden frame costs
      // Chromium seconds to repaint. Opacity hides an inactive tab or a dock
      // that is off screen, while the retained clip and host opacity above keep
      // that guest out of sight and out of reach.
      const sized = guest.bounds.width > 0 && guest.bounds.height > 0;
      const kept = geometryOf(guest);
      const placed = kept.width > 0 && kept.height > 0;
      // Main drops the hole with the panel, so a dock that comes back reports
      // every guest as invisible until the browser view re-measures. Only what
      // this dock was painting may bridge that gap, and only for one grace
      // window: after it, main's own visibility is the only thing worth holding.
      const owned = !managed || Boolean(owner && guest.owner && sameWorkPanelGuestOwner(owner, guest.owner));
      const restored = !page && placed && performance.now() < restoreUntil && paintedBefore.has(guest.id);
      const painted = !presented || (owned && ((sized && guest.visible) || restored));
      if (presented) {
        if (painted) paintedBefore.add(guest.id);
        else paintedBefore.delete(guest.id);
      }
      element.style.visibility = "visible";
      element.style.opacity = painted ? "1" : "0";
      element.style.pointerEvents = painted && interactive ? "auto" : "none";
      element.dataset.inputBlocked = String(!painted || !interactive);
      // A retained background page is not a visible page temporarily blocked by a transition.
      element.dataset.backgroundGuest = String(!presented || !painted);
    }
    if (moving) frame = requestAnimationFrame(syncPresentation);
  };
  const observer = new ResizeObserver(syncPresentation);
  const apply = (next: WorkPanelGuestSnapshot) => {
    if (!next || next.revision <= revision) return;
    revision = next.revision;
    snapshot = next;
    const live = new Set(next.guests.map(guest => guest.id));
    for (const [id, element] of elements) if (!live.has(id)) { element.remove(); elements.delete(id); }
    for (const id of paintedBefore) if (!live.has(id)) paintedBefore.delete(id);
    for (const guest of next.guests) {
      let element = elements.get(guest.id);
      if (!element) {
        element = document.createElement("webview");
        element.setAttribute("partition", guest.partition);
        element.setAttribute("src", guest.src);
        element.setAttribute("data-guest-id", guest.id);
        Object.assign(element.style, { position: "absolute", display: "flex", border: "0", visibility: "visible" });
        elements.set(guest.id, element);
        host.append(element);
      }
      // Never reassign src, reparent, or unmount on selection. Main owns disposal.
      // Geometry also stays put while no rect is reported: main drops the hole
      // with the panel, and resizing a guest re-throttles its paint surface.
      if (guest.bounds.width > 0 && guest.bounds.height > 0) retained.set(guest.id, guest.bounds);
      const kept = geometryOf(guest);
      Object.assign(element.style, {
        left: `${kept.x}px`, top: `${kept.y}px`,
        width: `${Math.max(1, kept.width)}px`, height: `${Math.max(1, kept.height)}px`,
        zIndex: guest.layer === "page" ? "2" : "1",
      });
    }
    syncPresentation();
  };
  // React commits and unmounts must suppress stale guests before paint, not
  // after their asynchronous hide reaches main and returns as a new snapshot.
  new MutationObserver(records => {
    if (records.some(record => {
      const target = record.target;
      if (!(target instanceof Element) || host.contains(target)) return false;
      if (target.closest(".work-panel, .plugin-page")) return true;
      return record.type === "childList" && [...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches(".work-panel, .plugin-page, .app-shell") || node.querySelector(".work-panel, .plugin-page")));
    })) syncPresentation();
  }).observe(document.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ["class", "style", "data-exiting", "data-guest-session", "data-guest-tab", "data-guest-blocked"] });
  document.addEventListener("animationstart", event => {
    if (event.target instanceof Element && event.target.matches(".work-panel")) syncPresentation();
  });
  document.addEventListener("animationend", event => {
    if (event.target instanceof Element && event.target.matches(".work-panel")) syncPresentation();
  });
  window.addEventListener("resize", syncPresentation);
  // Subscribe first; revision fencing prevents an older initial reply undoing a newer event.
  bridge.on(IPC.event.workPanelGuestsChanged, value => apply(value as WorkPanelGuestSnapshot));
  void bridge.invoke<WorkPanelGuestSnapshot>(IPC.invoke.workPanelGuestsGet).then(result => {
    if (!result.ok) throw new Error(result.error.message);
    apply(result.data);
  }).catch(error => {
    console.error("Work-panel guest initialization failed", error);
  });
}

export function WorkPanelGuestHost() {
  useEffect(() => { startWorkPanelGuestHost(); }, []);
  return null;
}
