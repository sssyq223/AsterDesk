import { useEffect, useRef, useState, type CSSProperties } from "react";

/**
 * Keys the reasoning slider owns while focused. Stopping propagation keeps the
 * menu keyboard handler from using these keys for navigation.
 */
const THINKING_SLIDER_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Enter",
]);
// Stable per-index pseudo-random values preserve spark positions and phases.
const THINKING_SPARK_COUNT = 90;
const THINKING_SLIDER_SPEED = 1.5;
const thinkingSparkNoise = (index: number, seed: number) => {
  const value = Math.sin(index * 12.9898 + seed * 78.233) * 43758.5453;
  return value - Math.floor(value);
};
const THINKING_SPARKS = Array.from({ length: THINKING_SPARK_COUNT }, (_, index) => {
  const noise = (seed: number) => thinkingSparkNoise(index, seed);
  const duration = (0.9 + noise(4) * 1.9) / THINKING_SLIDER_SPEED;
  return {
    left: `${(noise(1) * 100).toFixed(2)}%`,
    top: `${(18 + noise(2) * 64).toFixed(2)}%`,
    size: (1.4 + noise(3) * 2.2).toFixed(2),
    cycle: duration.toFixed(2),
    delay: (-(noise(5) * duration)).toFixed(2),
  };
});
const THINKING_SPARK_ORDER = THINKING_SPARKS.map((_, index) => index);
for (let index = THINKING_SPARK_ORDER.length - 1; index > 0; index -= 1) {
  const other = Math.floor(thinkingSparkNoise(index, 6) * (index + 1));
  [THINKING_SPARK_ORDER[index], THINKING_SPARK_ORDER[other]] =
    [THINKING_SPARK_ORDER[other], THINKING_SPARK_ORDER[index]];
}

export type ThinkingSliderProps<Level extends string = string> = {
  levels: Level[]; value: string; label: string; active?: boolean;
  formatLevel: (level: string) => string;
  onChange: (level: Level) => unknown;
  commitOnRelease?: boolean;
};

/** Shared desktop/mobile reasoning ladder; hosts own model capabilities and persistence. */
export function ThinkingSlider<Level extends string>({ levels: thinkingMenuLevels, value: thinkingLevel, label,
  formatLevel, onChange, active = true, commitOnRelease = false }: ThinkingSliderProps<Level>) {
  const open = active, view = "root";
  const pendingLevel = useRef<Level | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const commitThinkingLevel = (level: Level) => {
    const result = onChange(level);
    if (commitOnRelease) {
      setSaving(true);
      const finish = () => { setSaving(false); setDragThinkingIndex(null); };
      void Promise.resolve(result).then(finish, finish);
    }
    return result;
  };
  // Geometry and visuals are derived from the settings ladder selection.
  const thinkingSliderIndex = Math.max(
    thinkingMenuLevels.findIndex((level) => level === thinkingLevel),
    0,
  );
  // Local drag lead keeps the selection parked on its stop while the store
  // confirmation lands, then clears once the store confirms.
  const thinkingLevelsKey = thinkingMenuLevels.join("|");
  const [dragThinkingIndex, setDragThinkingIndex] = useState<number | null>(null);
  useEffect(() => {
    setDragThinkingIndex(null);
  }, [thinkingLevelsKey]);
  useEffect(() => {
    if (dragThinkingIndex === null) return;
    if (thinkingMenuLevels[dragThinkingIndex] === thinkingLevel) {
      setDragThinkingIndex(null);
    }
  }, [dragThinkingIndex, thinkingLevel, thinkingLevelsKey, thinkingMenuLevels]);
  const thinkingSliderValue = dragThinkingIndex ?? thinkingSliderIndex;
  const THUMB_PX = 26;
  const TRACK_PAD = 2;
  const [thinkingDragging, setThinkingDragging] = useState(false);
  const [thinkingTrackWidth, setThinkingTrackWidth] = useState(0);
  const thinkingSliderRef = useRef<HTMLDivElement>(null);
  const thinkingBurstRef = useRef<HTMLDivElement>(null);
  const thinkingLastStepRef = useRef(-1);

  const thinkingSliderRatio =
    thinkingMenuLevels.length > 1 ? thinkingSliderValue / (thinkingMenuLevels.length - 1) : 0;
  const thinkingInset = THUMB_PX / 2 + TRACK_PAD;
  const thinkingTravel = thinkingInset +
    Math.max(0, thinkingTrackWidth - thinkingInset * 2) * thinkingSliderRatio;
  const thinkingFillRight = Math.min(
    thinkingTrackWidth,
    thinkingTravel + THUMB_PX / 2 + TRACK_PAD,
  );
  // Percentage geometry is identical to measured travel and is safe before
  // AnchoredMenu has mounted and laid out the slider.
  const thinkingFallbackLeft = `calc(var(--thumb) / 2 + 2px + (100% - var(--thumb) - 4px) * ${thinkingSliderRatio})`;
  const thinkingFallbackFill = `calc(var(--thumb) + 4px + (100% - var(--thumb) - 4px) * ${thinkingSliderRatio})`;
  const thinkingThumbLeft = thinkingTrackWidth > 0 ? `${thinkingTravel}px` : thinkingFallbackLeft;
  const thinkingClip = thinkingSliderValue === 0
    ? "inset(0 100% 0 0 round 999px)"
    : thinkingTrackWidth > 0
      ? `inset(0 calc(100% - ${thinkingFillRight}px) 0 0 round 999px)`
      : `inset(0 calc(100% - ${thinkingFallbackFill}) 0 0 round 999px)`;
  const thinkingIntensity = thinkingSliderValue === 0
    ? 0
    : Math.max(0, Math.min(1, (thinkingSliderRatio * 100 - 25) / 75));
  const thinkingLiveSparkCount = Math.round(thinkingIntensity * THINKING_SPARKS.length);

  useEffect(() => {
    if (!open || view !== "root") {
      setThinkingTrackWidth(0);
      setThinkingDragging(false);
      return;
    }
    let observer: ResizeObserver | undefined;
    let frame = 0;
    const measure = () => {
      const node = thinkingSliderRef.current;
      if (node) setThinkingTrackWidth(node.getBoundingClientRect().width);
    };
    const observe = () => {
      const node = thinkingSliderRef.current;
      // AnchoredMenu may mount its children after this effect first runs.
      if (!node) {
        frame = window.requestAnimationFrame(observe);
        return;
      }
      measure();
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(measure);
        observer.observe(node);
      }
    };
    if (thinkingMenuLevels.length > 1) observe();
    window.addEventListener("resize", measure);
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open, view, thinkingLevelsKey]);

  useEffect(() => {
    if (!open || view !== "root") {
      thinkingLastStepRef.current = -1;
      return;
    }
    const previous = thinkingLastStepRef.current;
    thinkingLastStepRef.current = thinkingSliderValue;
    const burst = thinkingBurstRef.current;
    if (burst && thinkingSliderValue === thinkingMenuLevels.length - 1 && thinkingSliderValue > previous) {
      burst.dataset.fire = "false";
      void burst.offsetWidth;
      burst.dataset.fire = "true";
    }
  }, [open, view, thinkingSliderValue, thinkingLevelsKey, thinkingMenuLevels.length]);

  // Inverse of thumb travel: snap the pointer to the nearest real ladder stop.
  const commitFromPointer = (clientX: number, phase: "start" | "move") => {
    const node = thinkingSliderRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const inset = THUMB_PX / 2 + TRACK_PAD;
    const usable = Math.max(1, rect.width - inset * 2);
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left - inset) / usable));
    const last = thinkingMenuLevels.length - 1;
    const index = Math.round(ratio * last);
    if (phase === "move" && index === thinkingSliderValue) return;
    setDragThinkingIndex(index);
    const level = thinkingMenuLevels[index];
    pendingLevel.current = level;
    if (!commitOnRelease && level && level !== thinkingLevel) void commitThinkingLevel(level);
  };

  return (
    <div className="composer-thinking-slider-container">
      <div
        ref={thinkingSliderRef}
        className="composer-thinking-slider"
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={thinkingMenuLevels.length - 1}
        aria-valuenow={thinkingSliderValue}
        aria-valuetext={formatLevel(thinkingMenuLevels[thinkingSliderValue] ?? thinkingLevel)}
        aria-disabled={saving || !active}
        data-motion={thinkingDragging ? "drag" : "settle"}
        onPointerDown={(event) => {
          if (saving || !active || !event.isPrimary || event.button !== 0) return;
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic or already-released pointers cannot be captured.
          }
          setThinkingDragging(true);
          commitFromPointer(event.clientX, "start");
        }}
        onPointerMove={(event) => {
          if (!thinkingDragging) return;
          commitFromPointer(event.clientX, "move");
        }}
        onPointerUp={(event) => {
          if (saving || !thinkingDragging) return;
          if (commitOnRelease) commitFromPointer(event.clientX, "move");
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          setThinkingDragging(false);
          if (commitOnRelease && pendingLevel.current && pendingLevel.current !== thinkingLevel) {
            void commitThinkingLevel(pendingLevel.current);
          }
        }}
        onPointerCancel={() => { setThinkingDragging(false); if (commitOnRelease) setDragThinkingIndex(null); }}
        onKeyDown={(event) => {
          if (!THINKING_SLIDER_KEYS.has(event.key)) return;
          event.stopPropagation();
          event.preventDefault();
          if (saving || !active) return;
          const last = thinkingMenuLevels.length - 1;
          const current = thinkingSliderValue;
          const next =
            event.key === "Home" ? 0
              : event.key === "End" ? last
                : event.key === "ArrowLeft" || event.key === "ArrowDown" || event.key === "PageDown"
                  ? Math.max(0, current - 1)
                  : Math.min(last, current + 1);
          if (next === current) return;
          setDragThinkingIndex(next);
          const level = thinkingMenuLevels[next];
          if (level && level !== thinkingLevel) void commitThinkingLevel(level);
        }}
      >
        <div className="composer-thinking-slider-groove" />
        <div className="composer-thinking-slider-range" style={{ clipPath: thinkingClip }} />
        <div
          className="composer-thinking-slider-particles"
          aria-hidden="true"
          style={{
            clipPath: thinkingClip,
            opacity: (thinkingIntensity * 0.95).toFixed(3),
            "--spark-scale": (1 / (1 + 1.8 * thinkingIntensity)).toFixed(3),
          } as CSSProperties}
        >
          {THINKING_SPARKS.map((spark, index) => (
            <span
              key={index}
              className="composer-thinking-slider-spark"
              data-live={THINKING_SPARK_ORDER.indexOf(index) < thinkingLiveSparkCount ? "true" : "false"}
              style={{
                left: spark.left,
                top: spark.top,
                width: `${spark.size}px`,
                height: `${spark.size}px`,
                "--spark-cycle": `${spark.cycle}s`,
                animationDelay: `${spark.delay}s`,
              } as CSSProperties}
            />
          ))}
        </div>
        <div
          ref={thinkingBurstRef}
          className="composer-thinking-slider-burst"
          aria-hidden="true"
          onAnimationEnd={(event) => { event.currentTarget.dataset.fire = "false"; }}
        />
        <div className="composer-thinking-slider-ticks" aria-hidden="true">
          {thinkingMenuLevels.slice(1, -1).map((_, index) => {
            const stop = (index + 1) / (thinkingMenuLevels.length - 1);
            return (
              <div
                key={index}
                className="composer-thinking-slider-tick"
                style={{ left: `calc(var(--thumb) / 2 + 2px + (100% - var(--thumb) - 4px) * ${stop})` }}
              />
            );
          })}
        </div>
        <div className="composer-thinking-slider-thumbpos" style={{ left: thinkingThumbLeft }}>
          <div className="composer-thinking-slider-thumbspring">
            <div className="composer-thinking-slider-thumb" />
          </div>
        </div>
      </div>
    </div>
  );
}
