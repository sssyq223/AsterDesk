import { createContext, useEffect, useRef, useState } from "react";

// Context updates reach retained/memoized rows when a newer body takes over.
export const StreamingRevealContext = createContext<string | null>(null);

export function latestRevealMessageId(
  messages: readonly { id: string; role: string; content?: string }[],
  visible: boolean,
): string | null {
  if (!visible) return null;
  return messages.findLast((message) =>
    message.role === "assistant" && Boolean(message.content?.trim()),
  )?.id ?? null;
}

const STREAM_FRAME_MS = 50;
const MIN_ARRIVAL_INTERVAL_SECONDS = 0.01;

export type AdaptiveStreamingStep = {
  advance: number;
  carry: number;
  rate: number;
};

/**
 * Advance the display buffer using recent provider throughput and the amount
 * of text waiting to be painted. The rate rises when a burst builds up, then
 * eases down near the live tail instead of exposing uneven network chunks.
 */
export function calculateAdaptiveStreamingStep({
  backlog,
  rate,
  elapsedSeconds,
  carry,
}: {
  backlog: number;
  rate: number;
  elapsedSeconds: number;
  carry: number;
}): AdaptiveStreamingStep {
  if (backlog <= 0) return { advance: 0, carry, rate: Math.max(1, rate) };

  let nextRate = Math.max(1, rate);
  const smoothingSteps = Math.max(1, Math.ceil(elapsedSeconds / 0.05));
  for (let index = 0; index < smoothingSteps; index += 1) {
    if (backlog < nextRate * 1.5) {
      nextRate = (backlog + nextRate * 1.5) / 2;
    }
    if (backlog > nextRate / 1.2) {
      nextRate = (backlog + nextRate / 1.2) / 2;
    }
  }
  nextRate = Math.max(1, nextRate);

  const exactAdvance = elapsedSeconds * nextRate + carry;
  const wholeAdvance = Math.min(backlog, Math.floor(exactAdvance));
  return {
    advance: wholeAdvance,
    carry: exactAdvance - Math.floor(exactAdvance),
    rate: nextRate,
  };
}

let wordSegmenter: Intl.Segmenter | null | undefined;

function getWordSegmenter(): Intl.Segmenter | null {
  if (wordSegmenter !== undefined) return wordSegmenter;
  wordSegmenter =
    typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(undefined, { granularity: "word" })
      : null;
  return wordSegmenter;
}

/**
 * Split live prose into stable word-like runs. Whitespace and punctuation stay
 * attached to the preceding run, so a growing word keeps its DOM position and
 * only genuinely new runs receive the reveal animation.
 */
export function segmentStreamingText(text: string): string[] {
  if (!text) return [];
  const segmenter = getWordSegmenter();
  if (!segmenter) return Array.from(text);

  const result: string[] = [];
  for (const item of segmenter.segment(text)) {
    if (!item.segment) continue;
    if (!item.isWordLike || /^\s+$/u.test(item.segment)) {
      const previous = result.length - 1;
      if (previous >= 0) result[previous] += item.segment;
      else result.push(item.segment);
      continue;
    }
    result.push(item.segment);
  }
  return result;
}

function nowMilliseconds(): number {
  return typeof globalThis.performance?.now === "function"
    ? globalThis.performance.now()
    : Date.now();
}

/**
 * Smooth only the live assistant answer. Provider content remains authoritative
 * in the store; this hook drains a short display buffer at an adaptive cadence.
 * Terminal events finish the buffered tail naturally, while non-append resets
 * are shown immediately.
 */
export function useStreamingText(target: string, streaming: boolean, animate = true): string {
  const [displayed, setDisplayed] = useState(target);
  const displayedRef = useRef(displayed);
  const targetRef = useRef(target);
  const streamingRef = useRef(streaming);
  const timerRef = useRef<
    ReturnType<typeof globalThis.setTimeout> | undefined
  >(undefined);
  const rateRef = useRef(1);
  const lastArrivalRef = useRef<number | null>(null);
  const lastDrainRef = useRef<number | null>(null);
  const carryRef = useRef(0);
  const lastTargetLengthRef = useRef(target.length);
  const wasAnimatingRef = useRef(animate);
  // A retained pane's snapshot stays frozen while hidden, so revealing it can
  // flip `animate` from false to true in the same render that `target` jumps
  // to the finished reply. Snap immediately instead of replaying that backlog.
  const enteringAnimate = animate && !wasAnimatingRef.current;

  useEffect(() => {
    const justEnteredAnimate = animate && !wasAnimatingRef.current;
    wasAnimatingRef.current = animate;
    targetRef.current = target;
    streamingRef.current = streaming;

    const clearTimer = () => {
      if (timerRef.current === undefined) return;
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    };

    const resetToTarget = () => {
      clearTimer();
      displayedRef.current = target;
      lastTargetLengthRef.current = target.length;
      lastArrivalRef.current = null;
      lastDrainRef.current = null;
      carryRef.current = 0;
      rateRef.current = 1;
      setDisplayed(target);
    };

    if (!animate || justEnteredAnimate || !target.startsWith(displayedRef.current)) {
      resetToTarget();
      return;
    }

    const now = nowMilliseconds();
    const arrived = target.length - lastTargetLengthRef.current;
    if (arrived > 0) {
      if (lastArrivalRef.current === null) {
        rateRef.current = Math.max(1, arrived);
      } else {
        const elapsed = Math.max(
          (now - lastArrivalRef.current) / 1000,
          MIN_ARRIVAL_INTERVAL_SECONDS,
        );
        const measured = arrived / elapsed;
        rateRef.current = Math.max(1, measured * 0.1 + rateRef.current * 0.9);
      }
      lastArrivalRef.current = now;
      lastTargetLengthRef.current = target.length;
    } else if (target.length < lastTargetLengthRef.current) {
      resetToTarget();
      return;
    }

    const schedule = () => {
      if (timerRef.current !== undefined) return;
      if (lastDrainRef.current === null) lastDrainRef.current = nowMilliseconds();
      timerRef.current = globalThis.setTimeout(drain, STREAM_FRAME_MS);
    };

    const drain = () => {
      timerRef.current = undefined;
      const currentTarget = targetRef.current;
      if (!currentTarget.startsWith(displayedRef.current)) {
        displayedRef.current = currentTarget;
        setDisplayed(currentTarget);
        lastDrainRef.current = null;
        carryRef.current = 0;
        return;
      }

      const drainNow = nowMilliseconds();
      const elapsedSeconds = Math.max(
        (drainNow - (lastDrainRef.current ?? drainNow)) / 1000,
        0,
      );
      lastDrainRef.current = drainNow;
      const backlog = currentTarget.length - displayedRef.current.length;
      const step = calculateAdaptiveStreamingStep({
        backlog,
        rate: rateRef.current,
        elapsedSeconds,
        carry: carryRef.current,
      });
      rateRef.current = step.rate;
      carryRef.current = step.carry;

      if (step.advance > 0) {
        const next = currentTarget.slice(
          0,
          displayedRef.current.length + step.advance,
        );
        displayedRef.current = next;
        setDisplayed(next);
      }

      if (
        displayedRef.current.length < targetRef.current.length ||
        streamingRef.current
      ) {
        schedule();
      } else {
        lastDrainRef.current = null;
        carryRef.current = 0;
      }
    };

    if (displayedRef.current.length < target.length || streaming) schedule();
  }, [target, streaming, animate]);

  /*
    Clearing the pending timer is not enough on its own: the ref must be reset
    too. Development StrictMode runs every cleanup and then re-runs the effect,
    so a cleared-but-retained id makes the re-run's schedule() return early on a
    timer that will never fire again — the drain loop dies with the buffer still
    below the target, and the answer renders truncated until a newer message
    takes the animation over. Releasing the id lets the re-run schedule again.
  */
  useEffect(
    () => () => {
      if (timerRef.current !== undefined) {
        globalThis.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    },
    [],
  );

  // Do not paint one stale frame while waiting for the effect to clear backlog.
  return animate && !enteringAnimate ? displayed : target;
}
