import { currentSwitchTrace, recordSwitchStage } from "../../lib/performance-diagnostics";
import { probeBrowserSwitch } from "../../lib/browser-switch-diagnostics";
import { useEffect } from "react";
import { IPC } from "@asterdesk/shared/protocol";
import type { WorkPanelGuestSnapshot } from "../../../electron/shared/work-panel-guests";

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
  const guestIds = new WeakMap<HTMLElement, number>();
  const visibility = new WeakMap<HTMLElement, boolean>();
  let nextGuestId = 0;
  let revision = -1;
  let snapshot: WorkPanelGuestSnapshot = { revision: -1, guests: [] };
  let frame = 0;
  let managed = false;
  let observed: Element | null = null;

  // Layout geometry stays main-owned. Only the local dock clip and opacity are
  // sampled during motion: no IPC round trip and no guest viewport resize.
  const syncPresentation = () => {
    const trace = currentSwitchTrace();
    const startedAt = trace ? performance.now() : 0;
    cancelAnimationFrame(frame);
    frame = 0;
    const panel = document.querySelector<HTMLElement>(".work-panel");
    const viewport = panel?.querySelector(".work-panel-viewport");
    managed ||= Boolean(document.querySelector(".app-shell"));
    if (observed !== viewport) {
      observer.disconnect();
      observed = viewport ?? null;
      if (observed) observer.observe(observed);
    }
    const rect = viewport?.getBoundingClientRect();
    const opacity = panel ? Number(getComputedStyle(panel).opacity) : 0;
    const moving = Boolean(panel?.getAnimations().some(animation => animation.playState !== "finished" && animation.playState !== "idle"));
    const presented = !managed || Boolean(rect && rect.width > 0 && rect.height > 0 && opacity > 0);
    const interactive = presented && (!managed || (!moving && panel?.dataset.exiting !== "true"));
    host.style.clipPath = managed && rect
      ? `inset(${Math.max(0, rect.top)}px ${Math.max(0, innerWidth - rect.right)}px ${Math.max(0, innerHeight - rect.bottom)}px ${Math.max(0, rect.left)}px)`
      : "none";
    host.style.opacity = managed ? String(opacity) : "1";
    for (const guest of snapshot.guests) {
      const element = elements.get(guest.id);
      if (!element) continue;
      const visible = presented && guest.visible && guest.bounds.width > 0 && guest.bounds.height > 0;
      element.style.visibility = visible ? "visible" : "hidden";
      element.style.pointerEvents = visible && interactive ? "auto" : "none";
      element.dataset.inputBlocked = String(!visible || !interactive);
      if (visibility.get(element) !== visible) {
        visibility.set(element, visible);
        recordSwitchStage(trace, "guest-presented", { guestId: guestIds.get(element), visible,
          width: guest.bounds.width, height: guest.bounds.height });
        if (visible) probeBrowserSwitch(element, guestIds.get(element)!);
      }
    }
    if (trace && performance.now() - startedAt >= 16) recordSwitchStage(trace, "guest-layout-slow", {
      durationMs: performance.now() - startedAt,
    });
    if (moving) frame = requestAnimationFrame(syncPresentation);
  };
  const observer = new ResizeObserver(syncPresentation);
  const apply = (next: WorkPanelGuestSnapshot) => {
    if (!next || next.revision <= revision) return;
    recordSwitchStage(currentSwitchTrace(), "guest-snapshot", { revision: next.revision });
    revision = next.revision;
    snapshot = next;
    const live = new Set(next.guests.map(guest => guest.id));
    for (const [id, element] of elements) if (!live.has(id)) { element.remove(); elements.delete(id); }
    for (const guest of next.guests) {
      let element = elements.get(guest.id);
      if (!element) {
        element = document.createElement("webview");
        const guestId = ++nextGuestId;
        guestIds.set(element, guestId);
        recordSwitchStage(currentSwitchTrace(), "guest-created", { guestId });
        for (const [event, stage] of [["dom-ready", "guest-dom-ready"], ["did-start-loading", "guest-loading-start"],
          ["did-stop-loading", "guest-loading-stop"], ["did-finish-load", "guest-load-finish"]]) {
          const guestElement = element;
          guestElement.addEventListener(event!, () => {
            if (!visibility.get(guestElement)) return;
            recordSwitchStage(currentSwitchTrace(), stage!, { guestId });
            if (event === "dom-ready") probeBrowserSwitch(guestElement, guestId);
          });
        }
        element.setAttribute("partition", guest.partition);
        element.setAttribute("src", guest.src);
        element.setAttribute("data-guest-id", guest.id);
        Object.assign(element.style, { position: "absolute", display: "flex", border: "0", visibility: "hidden" });
        elements.set(guest.id, element);
        host.append(element);
      }
      // Never reassign src, reparent, or unmount on selection. Main owns disposal.
      const { x, y, width, height } = guest.bounds;
      Object.assign(element.style, {
        left: `${x}px`, top: `${y}px`, width: `${Math.max(1, width)}px`, height: `${Math.max(1, height)}px`,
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
      if (target.closest(".work-panel")) return true;
      return record.type === "childList" && [...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches(".work-panel, .app-shell") || node.querySelector(".work-panel")));
    })) syncPresentation();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "data-exiting"] });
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
