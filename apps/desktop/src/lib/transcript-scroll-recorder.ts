import {
  transcriptScrollDiagnostics,
  type ScrollDiagnosticGeometry,
  type ScrollDiagnosticSource,
  type ScrollDiagnosticState,
} from "./transcript-scroll-diagnostics";

let anchorSerial = 0;

/** A passive observer of one pane. No scroll/padding writes or animation frames. */
export function createTranscriptScrollRecorder(
  scroller: HTMLElement,
  content: HTMLElement,
  state: () => ScrollDiagnosticState,
  diagnostics = transcriptScrollDiagnostics,
) {
  let anchor: HTMLElement | null = null;
  let serial = 0;
  const measure = (): ScrollDiagnosticGeometry => {
    const viewport = scroller.getBoundingClientRect();
    if (!anchor || !content.contains(anchor)) {
      const hit = scroller.ownerDocument.elementFromPoint(
        viewport.left + viewport.width / 2,
        viewport.top + Math.min(160, viewport.height / 2),
      );
      const candidate = hit?.closest<HTMLElement>("[data-message-id]") ?? null;
      anchor = candidate && content.contains(candidate) ? candidate : null;
      serial = ++anchorSerial;
    }
    const anchorTop = anchor ? anchor.getBoundingClientRect().top - viewport.top : null;
    const style = getComputedStyle(content);
    return {
      scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      contentHeight: content.getBoundingClientRect().height,
      paddingBottom: Number.parseFloat(style.paddingBottom) || 0,
      dockHeight: Number.parseFloat(style.getPropertyValue("--composer-dock-height")) || 0,
      anchorTop, anchorDocumentTop: anchorTop === null ? null : anchorTop + scroller.scrollTop,
      anchorSerial: serial,
    };
  };
  const capture = (source: ScrollDiagnosticSource, stage: "event" | "before" | "after" = "event") => {
    diagnostics.record(source, stage, state(), measure);
  };
  let disconnect = () => {};
  const sync = () => {
    disconnect();
    disconnect = () => {};
    const current = state();
    if (!current.visible || !diagnostics.accepts(current.sessionId)) return;
    const scroll = () => capture("native-scroll");
    const input = () => capture("reader-input");
    const dock = () => capture("composer-layout");
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => capture("resize"));
    const mutation = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => capture("mutation"));
    resize?.observe(scroller);
    resize?.observe(content);
    mutation?.observe(content, { childList: true, subtree: true, characterData: true });
    scroller.addEventListener("scroll", scroll, { passive: true });
    scroller.addEventListener("wheel", input, { passive: true });
    scroller.addEventListener("pointerdown", input, { passive: true });
    scroller.addEventListener("touchstart", input, { passive: true });
    scroller.addEventListener("keydown", input);
    scroller.ownerDocument.defaultView?.addEventListener("asterdesk:composer-layout", dock);
    disconnect = () => {
      resize?.disconnect();
      mutation?.disconnect();
      scroller.removeEventListener("scroll", scroll);
      scroller.removeEventListener("wheel", input);
      scroller.removeEventListener("pointerdown", input);
      scroller.removeEventListener("touchstart", input);
      scroller.removeEventListener("keydown", input);
      scroller.ownerDocument.defaultView?.removeEventListener("asterdesk:composer-layout", dock);
    };
    capture("capture-start");
  };
  const unsubscribe = diagnostics.subscribe(sync);
  return {
    capture,
    connect() { capture("pane-visibility"); sync(); },
    around(source: ScrollDiagnosticSource, action: () => void) {
      if (!diagnostics.accepts(state().sessionId)) { action(); return; }
      capture(source, "before");
      try { action(); } finally { capture(source, "after"); }
    },
    dispose() { capture("unmount"); unsubscribe(); disconnect(); },
  };
}
