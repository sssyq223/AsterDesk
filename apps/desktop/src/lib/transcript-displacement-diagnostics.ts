export type TranscriptDiagnosticState = {
  loading: boolean; more: boolean; count: number; running: boolean; older: boolean;
};
type Row = Record<string, string | number | boolean>;

/**
 * Read-only view of the composer dock's publication, supplied by the composer
 * module. Kept as an injected reader so this recorder stays a pure DOM sampler
 * and never becomes a second writer of `--composer-dock-height`.
 */
export type DockSnapshot = {
  /** Publication counter; `0` means nothing has ever been published. */
  revision: number;
  /** Session that owns the published reserve, already shortened for the log. */
  owner: string;
  /** Height last written to `--composer-dock-height`, or null when unknown. */
  height: number | null;
};

type VisibilityProbe = { checkVisibility?: (options?: Record<string, boolean>) => boolean };

/** IDs only, never text, URLs, paths, or arbitrary data attributes. */
function tagOf(node: Node | null): string {
  if (!node) return "-";
  if (node.nodeType === 3) return "#text";
  if (node.nodeType !== 1) return "#" + node.nodeType;
  const el = node as HTMLElement;
  const classes = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean) : [];
  const name = el.tagName.toLowerCase() + classes.slice(0, 2).map(c => "." + c).join("");
  const messageId = el.dataset?.messageId;
  return messageId && /^[a-f0-9]{8}-/i.test(messageId) ? name + "@" + messageId.slice(0, 8) : name;
}

/**
 * One short line per mutation batch. The point is to attribute a geometry
 * change to the element that caused it, and to show whether it was a row being
 * added, removed, or restyled - the three causes that look identical in
 * scrollTop alone.
 */
function describeMutations(records?: MutationRecord[]): string {
  if (!records || !records.length) return "";
  const parts: string[] = [];
  for (const record of records.slice(0, 3)) {
    if (record.type === "childList") {
      const added = Array.from(record.addedNodes).slice(0, 2).map(tagOf).join("+");
      const removed = Array.from(record.removedNodes).slice(0, 2).map(tagOf).join("+");
      parts.push(`${tagOf(record.target)} +[${added}] -[${removed}]`);
    } else if (record.type === "attributes") {
      parts.push(`${tagOf(record.target)}@${record.attributeName ?? "?"}`);
    } else {
      parts.push(`${tagOf(record.target)}~text`);
    }
  }
  if (records.length > 3) parts.push(`...${records.length}`);
  return parts.join(" | ").slice(0, 180);
}

/** True when the pane is actually painted, not merely mounted and retained. */
function isRevealed(el: HTMLElement): boolean {
  const probe = el as unknown as VisibilityProbe;
  if (typeof probe.checkVisibility === "function") {
    try {
      return probe.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    } catch {
      return true;
    }
  }
  return el.offsetParent !== null;
}

/** Read-only pre-layout baseline and bounded geometry bursts; no idle frame loop. */
export function observeTranscriptDisplacement(
  el: HTMLElement,
  content: HTMLElement,
  sessionId: string,
  readState: () => TranscriptDiagnosticState,
  send: (batch: unknown) => Promise<unknown>,
  readDock?: () => DockSnapshot | null,
): () => void {
  const capture = crypto.randomUUID();
  const startedAt = Date.now();
  const start = performance.now();
  const sessionPrefix = sessionId.slice(0, 8);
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
  /** rAF ticks that found nothing new; says how long a state stayed on screen. */
  let quietFrames = 0;
  /** Last mutation batch, so the frames it triggers can be attributed to it. */
  let mutationNote = "";
  let dockCache: HTMLElement | null = null;
  const dockElement = (): HTMLElement | null => {
    if (dockCache && dockCache.isConnected) return dockCache;
    dockCache = typeof document.querySelector === "function"
      ? document.querySelector<HTMLElement>(".composer-dock") : null;
    return dockCache;
  };
  /** Child heights of the dock: which row appeared or collapsed this time. */
  const dockRowHeights = (dock: HTMLElement): string => {
    const rows: number[] = [];
    for (const child of Array.from(dock.children).slice(0, 5)) {
      rows.push(Math.round(child.getBoundingClientRect().height));
    }
    return rows.join(",");
  };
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
    const dock = dockElement();
    const dockHeight = dock ? Math.round(dock.getBoundingClientRect().height) : 0;
    const snapshot = readDock?.() ?? null;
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
      // Frame-level attribution: was this pane painted, what last changed, and
      // what does the composer say its own dock currently is.
      revealed: isRevealed(el), mut: mutationNote,
      dockH: dockHeight, dockRows: dock ? dockRowHeights(dock) : "",
      dockVar: snapshot?.height ?? 0, dockRev: snapshot?.revision ?? 0,
      dockOwner: snapshot?.owner ?? "",
      dockPub: !!snapshot && snapshot.revision > 0 && snapshot.owner === sessionPrefix,
    };
    // IDs only, never text, URLs, paths, or arbitrary data attributes.
    const messageId = anchor?.dataset.messageId;
    if (messageId && /^[a-f0-9-]{36}$/i.test(messageId)) geometry.messageId = messageId;
    const signature = JSON.stringify(geometry);
    // Unchanged states still matter: `frames` records how many paints a state
    // survived, which is the difference between "never drawn" and "drawn, then
    // moved". It is attached after dedup so it cannot defeat the dedup.
    if (signature === last && !["start", "first-frame", "end", "input", "reveal-pane"].includes(event)) return;
    last = signature;
    const row: Row = { event, ms: Math.round((performance.now() - start) * 100) / 100, frames: quietFrames, ...geometry };
    quietFrames = 0;
    lastGeometry = row;
    if (samples.length >= 80) { samples.shift(); dropped++; }
    samples.push(row);
    if (samples.length >= 60) flush();
  };
  const tick = () => {
    frame = 0;
    quietFrames++;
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
  const mutation = new MutationObserver(records => {
    mutationNote = describeMutations(records);
    sample("mutation");
    schedule("mutation");
  });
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
