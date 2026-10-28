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
  let revision = -1;
  const apply = (snapshot: WorkPanelGuestSnapshot) => {
    if (!snapshot || snapshot.revision <= revision) return;
    revision = snapshot.revision;
    const live = new Set(snapshot.guests.map(guest => guest.id));
    for (const [id, element] of elements) if (!live.has(id)) { element.remove(); elements.delete(id); }
    for (const guest of snapshot.guests) {
      let element = elements.get(guest.id);
      if (!element) {
        element = document.createElement("webview");
        element.setAttribute("partition", guest.partition);
        element.setAttribute("src", guest.src);
        element.setAttribute("data-guest-id", guest.id);
        Object.assign(element.style, { position: "absolute", display: "flex", border: "0" });
        elements.set(guest.id, element);
        host.append(element);
      }
      // Never reassign src, reparent, or unmount on selection. All destroy events originate in main.
      const { x, y, width, height } = guest.bounds;
      Object.assign(element.style, {
        left: `${x}px`, top: `${y}px`, width: `${Math.max(1, width)}px`, height: `${Math.max(1, height)}px`,
        visibility: guest.visible && width > 0 && height > 0 ? "visible" : "hidden",
        pointerEvents: guest.visible ? "auto" : "none", zIndex: guest.layer === "page" ? "2" : "1",
      });
    }
  };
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
