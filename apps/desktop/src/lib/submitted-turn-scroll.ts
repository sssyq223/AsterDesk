export type SubmittedScrollMotion = {
  updateTarget: (top: number) => void;
  cancel: () => void;
};

/** One interruptible placement animation, not a new smooth scroll per token. */
export function animateSubmittedScroll(options: {
  from: number;
  to: number;
  write: (top: number) => void;
  complete: () => void;
  reducedMotion?: boolean;
  preset?: "submission" | "jump";
  duration?: number;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (frame: number) => void;
}): SubmittedScrollMotion {
  const request = options.requestFrame ?? requestAnimationFrame;
  const cancelFrame = options.cancelFrame ?? cancelAnimationFrame;
  const jump = options.preset === "jump";
  const duration = Math.max(0, options.duration ?? (jump ? 220 : 500));
  // Unit step response of a critically damped spring, normalized to land
  // exactly at the endpoint. It starts at rest and never overshoots.
  const springEnd = 1 - 10 * Math.exp(-9);
  let target = options.to;
  let position = options.from;
  let previousEase = 0;
  let frame = 0;
  let startedAt: number | undefined;
  let stopped = false;
  const motion = {
    updateTarget(top: number) { if (!stopped) target = top; },
    cancel() { stopped = true; cancelFrame(frame); },
  };
  if (options.reducedMotion || duration === 0 || Math.abs(target - options.from) < 1) {
    stopped = true;
    options.write(target);
    options.complete();
    return motion;
  }
  const tick: FrameRequestCallback = (now) => {
    if (stopped) return;
    startedAt ??= now;
    const progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
    const phase = 9 * progress;
    const eased = jump ? 1 - (1 - progress) ** 3 : (1 - (1 + phase) * Math.exp(-phase)) / springEnd;
    // Apply the remaining fraction from the last painted position. A new
    // target during streaming must not retroactively scale the distance traveled.
    if (progress === 1) position = target;
    else if (eased > previousEase) position += (target - position) * (eased - previousEase) / (1 - previousEase);
    previousEase = eased;
    options.write(position);
    if (progress < 1) {
      frame = request(tick);
    } else {
      stopped = true;
      options.complete();
    }
  };
  frame = request(tick);
  return motion;
}
