import { useLayoutEffect, useRef, type RefObject } from "react";
import { api } from "../lib/api";

/** Opt-in, bounded cold-entry diagnostics. No text, titles or paths. */
export function useTranscriptScrollDiagnostics({ sessionId, paneVisible, scrollRef, contentRef, state }: {
  sessionId: string | undefined;
  paneVisible: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  state: { loading: boolean; more: boolean; count: number; running: boolean; older: boolean };
}): void {
  const latest = useRef(state);
  latest.current = state;
  useLayoutEffect(() => {
    // Geometry reads force layout; never sample normal navigation. Opt in only
    // for this renderer session, then re-enter the conversation to capture.
    try {
      if (window.sessionStorage.getItem("asterdesk.debug.scrollDiagnostics") !== "1") return;
    } catch {
      return;
    }
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!paneVisible || !sessionId || !el || !content) return;
    const capture = crypto.randomUUID();
    const startedAt = Date.now();
    const start = performance.now();
    let samples: Record<string, number | boolean | string>[] = [];
    let last = "";
    let frame = 0;
    let stopped = false;
    let count = 0;
    const flush = () => {
      if (!samples.length) return;
      const batch = samples;
      samples = [];
      void api.recordScrollDiagnostics({ capture, startedAt, samples: batch }).catch(() => {});
    };
    const sample = (event: string) => {
      if (stopped || count >= 1600) return;
      const geometry = {
        top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight,
        width: el.clientWidth, body: content.offsetHeight,
        inset: Number.parseFloat(getComputedStyle(content).paddingBottom) || 0,
        ...latest.current,
      };
      const signature = JSON.stringify(geometry);
      if (event === "frame" && signature === last) return;
      last = signature;
      count++;
      samples.push({ event, ms: Math.round((performance.now() - start) * 100) / 100, ...geometry });
      if (samples.length >= 120) flush();
    };
    const onScroll = () => sample("scroll");
    const onInput = () => sample("input");
    const resize = new ResizeObserver(() => sample("resize"));
    resize.observe(el); resize.observe(content);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onInput, { passive: true });
    el.addEventListener("touchmove", onInput, { passive: true });
    el.addEventListener("keydown", onInput);
    const interval = window.setInterval(flush, 1000);
    const stop = () => {
      if (stopped) return;
      sample("end"); stopped = true;
      cancelAnimationFrame(frame); window.clearInterval(interval);
      resize.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onInput);
      el.removeEventListener("touchmove", onInput);
      el.removeEventListener("keydown", onInput);
      window.removeEventListener("pagehide", stop);
      flush();
    };
    const tick = () => {
      sample("frame");
      if (performance.now() - start >= 6000) stop();
      else frame = requestAnimationFrame(tick);
    };
    sample("start"); frame = requestAnimationFrame(tick);
    window.addEventListener("pagehide", stop);
    return stop;
  }, [sessionId, paneVisible, scrollRef, contentRef]);
}
