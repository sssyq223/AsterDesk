export type TranscriptDiagnosticState = {
  loading: boolean; more: boolean; count: number; running: boolean; older: boolean;
};
type Row = Record<string, string | number | boolean>;

/** Read-only pre-layout baseline and bounded geometry bursts; no idle frame loop. */
export function observeTranscriptDisplacement(
  el: HTMLElement,
  content: HTMLElement,
  sessionId: string,
  readState: () => TranscriptDiagnosticState,
  send: (batch: unknown) => Promise<unknown>,
): () => void {
  const capture = crypto.randomUUID();
  const startedAt = Date.now();
  const start = performance.now();
  let samples: Row[] = [];
  let frame = 0;
  let until = 0;
  let stopped = false;
  let sending = false;
  let dropped = 0;
  let reason = "start";
  let firstFrame = true;
  let last = "";
  let lastGeometry: Row | undefined;
  let inputAt = -Infinity;
  let anchor: HTMLElement | null = null;
  let anchorSerial = 0;
  const flush = () => {
    if (sending || !samples.length) return;
    sending = true;
    const batch = samples.splice(0, 80);
    void Promise.resolve().then(() => send({ capture, sessionId, startedAt, samples: batch }))
      .catch(() => {}).finally(() => { sending = false; if (stopped && samples.length) flush(); });
  };
  const sample = (event: string) => {
    if (stopped || document.visibilityState !== "visible") return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    // Keep one stable message. Anchor replacement is tagged separately, so a
    // different message cannot be mistaken for displacement of the old one.
    if (!anchor || !content.contains(anchor) || event !== "frame") {
      let nextAnchor: HTMLElement | null = null;
      const candidates = content.querySelectorAll<HTMLElement>("[data-message-id]");
      for (let i = candidates.length - 1; i >= Math.max(0, candidates.length - 60); i--) {
        const candidate = candidates[i]!;
        const box = candidate.getBoundingClientRect();
        if (box.height && box.bottom > rect.top && box.top < rect.bottom) { nextAnchor = candidate; break; }
      }
      if (nextAnchor !== anchor) { anchor = nextAnchor; anchorSerial++; }
    }
    const anchorRect = anchor?.getBoundingClientRect();
    const contentRect = content.getBoundingClientRect();
    const anchorTop = anchorRect ? anchorRect.top - rect.top : 0;
    const style = getComputedStyle(content);
    const geometry: Row = {
      top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight,
      width: el.clientWidth, body: content.offsetHeight,
      inset: Number.parseFloat(style.paddingBottom) || 0,
      runway: Number.parseFloat(style.getPropertyValue("--submitted-turn-runway")) || 0,
      viewportTop: rect.top, contentTop: contentRect.top - rect.top,
      anchor: anchorSerial, anchorPresent: !!anchorRect, anchorTop,
      anchorDocumentTop: anchorTop + el.scrollTop, anchorHeight: anchorRect?.height ?? 0,
      gap: el.scrollHeight - el.clientHeight - el.scrollTop,
      input: performance.now() - inputAt < 500, focused: document.hasFocus(),
      dropped, ...readState(),
    };
    // IDs only, never text, URLs, paths, or arbitrary data attributes.
    const messageId = anchor?.dataset.messageId;
    if (messageId && /^[a-f0-9-]{36}$/i.test(messageId)) geometry.messageId = messageId;
    const signature = JSON.stringify(geometry);
    if (signature === last && !["start", "first-frame", "end", "input", "reveal-pane"].includes(event)) return;
    last = signature;
    lastGeometry = geometry;
    if (samples.length >= 80) { samples.shift(); dropped++; }
    samples.push({ event, ms: Math.round((performance.now() - start) * 100) / 100, ...geometry });
    if (samples.length >= 60) flush();
  };
  const tick = () => {
    frame = 0;
    sample(firstFrame ? "first-frame" : reason);
    firstFrame = false; reason = "frame";
    if (performance.now() < until && !stopped && document.visibilityState === "visible") frame = requestAnimationFrame(tick);
  };
  const schedule = (event: string) => {
    if (stopped || document.visibilityState !== "visible") return;
    reason = event;
    until = performance.now() + 180;
    if (!frame) frame = requestAnimationFrame(tick);
  };
  const onScroll = () => schedule("scroll");
  const onInput = () => { inputAt = performance.now(); schedule("input"); };
  const visibility = () => {
    if (document.visibilityState !== "visible") { cancelAnimationFrame(frame); frame = 0; flush(); }
    else schedule("reveal-pane");
  };
  const resize = new ResizeObserver(() => { sample("resize"); schedule("resize"); });
  resize.observe(el); resize.observe(content);
  const mutation = new MutationObserver(() => { sample("mutation"); schedule("mutation"); });
  mutation.observe(content, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["class", "style", "hidden", "open"] });
  el.addEventListener("scroll", onScroll, { passive: true });
  for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) el.addEventListener(event, onInput, { passive: true });
  document.addEventListener("visibilitychange", visibility);
  const interval = window.setInterval(flush, 1000);
  const stop = () => {
    if (stopped) return;
    // React may already have dirtied layout for the incoming session. Never
    // force it here, or attribute its geometry to the departing capture.
    if (lastGeometry) {
      if (samples.length >= 80) { samples.shift(); dropped++; }
      samples.push({ ...lastGeometry, event: "end", geometryReused: true,
        ms: Math.round((performance.now() - start) * 100) / 100, dropped });
    }
    stopped = true;
    cancelAnimationFrame(frame); window.clearInterval(interval);
    resize.disconnect(); mutation.disconnect();
    el.removeEventListener("scroll", onScroll);
    for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) el.removeEventListener(event, onInput);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", stop);
    flush();
  };
  // Capture before the caller's positioning effects, not one rAF later when
  // an opening displacement may already have been compensated.
  sample("start");
  schedule("start");
  window.addEventListener("pagehide", stop);
  return stop;
}
