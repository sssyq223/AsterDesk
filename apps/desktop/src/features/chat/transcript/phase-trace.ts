import { useEffect } from "react";

/**
 * TEMPORARY DIAGNOSTIC — remove once the first-thinking-row offset is fixed.
 *
 * The first resumed row (thinking/tool/prose) of a live turn can sit a few
 * pixels high, and only for that first handoff. Static CSS could not reproduce
 * it under either rule set, so the geometry has to be sampled from the real
 * renderer while the handoff happens.
 *
 * Collects, per animation frame, the boxes that could move the first row:
 *   - the outer phase slot (direct child of .turn-process)
 *   - the inner phase slot (only rendered while processPhase exists)
 *   - the first body row and its text ink
 * and exposes them on window.__phaseTrace for CDP to read.
 */
export type PhaseSample = {
  t: number;
  outer: BoxInfo | null;
  inner: BoxInfo | null;
  body: BoxInfo | null;
  firstRow: BoxInfo | null;
  ink: number | null;
  clock: BoxInfo | null;
};

type BoxInfo = {
  top: number;
  height: number;
  marginTop: string;
  marginBottom: string;
  paddingTop: string;
  gap: string;
  display: string;
};

declare global {
  interface Window {
    __phaseTrace?: PhaseSample[];
    __phaseTraceStop?: () => void;
  }
}

function box(el: Element | null): BoxInfo | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return {
    top: Math.round(r.top * 100) / 100,
    height: Math.round(r.height * 100) / 100,
    marginTop: cs.marginTop,
    marginBottom: cs.marginBottom,
    paddingTop: cs.paddingTop,
    gap: cs.rowGap,
    display: cs.display,
  };
}

function inkTop(el: Element | null): number | null {
  if (!el) return null;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node) {
    if (node.textContent && node.textContent.trim().length > 0) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.height > 0) return Math.round(rect.top * 100) / 100;
    }
    node = walker.nextNode();
  }
  return null;
}

/** Start sampling for a few frames; safe to call repeatedly. */
export function startPhaseTrace(frames = 90): void {
  if (typeof window === "undefined") return;
  window.__phaseTrace = [];
  let left = frames;
  let raf = 0;
  const tick = () => {
    const proc = document.querySelector(".turn-process");
    if (proc) {
      const outer = proc.querySelector(
        ":scope > .transcript-runtime-phase.turn-process-runtime-phase",
      );
      const inner = proc.querySelector(
        '.turn-process-body > .turn-process-runtime-phase[data-phase-debug="inner"]',
      );
      const body = proc.querySelector(":scope > .turn-process-body");
      const firstRow =
        body?.querySelector(".turn-process-step") ??
        body?.querySelector(".tool-row") ??
        body?.querySelector(".prose-chat") ??
        null;
      window.__phaseTrace?.push({
        t: Math.round(performance.now()),
        outer: box(outer),
        inner: box(inner),
        body: box(body),
        firstRow: box(firstRow),
        ink: inkTop(firstRow),
        clock: box(proc.querySelector(":scope > .tool-activity-header")),
      });
      if (window.__phaseTrace && window.__phaseTrace.length > 400) {
        window.__phaseTrace.shift();
      }
    }
    left -= 1;
    if (left > 0) raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  window.__phaseTraceStop = () => cancelAnimationFrame(raf);
}

/**
 * Sample continuously while mounted. Cheap enough for a diagnostic build: one
 * getBoundingClientRect per frame on four elements.
 */
export function usePhaseTrace(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__phaseTrace = [];
    let raf = 0;
    const tick = () => {
      const proc = document.querySelector(".turn-process.active");
      if (proc) {
        const outer = proc.querySelector(
          ":scope > .transcript-runtime-phase.turn-process-runtime-phase",
        );
        const inner = proc.querySelector(
          '.turn-process-body > .turn-process-runtime-phase[data-phase-debug="inner"]',
        );
        const body = proc.querySelector(":scope > .turn-process-body");
        const firstRow =
          body?.querySelector(".turn-process-step") ??
          body?.querySelector(".tool-row") ??
          body?.querySelector(".prose-chat") ??
          null;
        const sample: PhaseSample = {
          t: Math.round(performance.now()),
          outer: box(outer),
          inner: box(inner),
          body: box(body),
          firstRow: box(firstRow),
          ink: inkTop(firstRow),
          clock: box(proc.querySelector(":scope > .tool-activity-header")),
        };
        const trace = window.__phaseTrace ?? [];
        trace.push(sample);
        if (trace.length > 400) trace.shift();
        window.__phaseTrace = trace;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
}
