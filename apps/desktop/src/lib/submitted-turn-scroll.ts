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
  duration?: number;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (frame: number) => void;
}): SubmittedScrollMotion {
  const request = options.requestFrame ?? requestAnimationFrame;
  const cancelFrame = options.cancelFrame ?? cancelAnimationFrame;
  const duration = Math.max(0, options.duration ?? 220);
  let target = options.to;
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
    const eased = 1 - (1 - progress) ** 3;
    options.write(options.from + (target - options.from) * eased);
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
