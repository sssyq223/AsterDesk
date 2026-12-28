export type BrowserPointerPoint = { x: number; y: number };

const FRAME_MS = 12;

/** Pace input and its marker together; never animate ahead of actual dispatch. */
export async function travelBrowserPointer(
  from: BrowserPointerPoint | undefined,
  to: BrowserPointerPoint,
  check: () => void,
  move: (point: BrowserPointerPoint) => Promise<void>,
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => number = () => performance.now(),
): Promise<void> {
  check();
  // Unknown positions start at the destination, never from an off-screen marker.
  const distance = from ? Math.hypot(to.x - from.x, to.y - from.y) : 0;
  if (!from || distance <= 8) {
    await move(to);
    check();
    return;
  }

  // Budget 36–96 ms for the approach. Timer jitter and dispatch both consume that budget.
  const frames = Math.min(8, 3 + Math.round(distance / 60));
  const duration = frames * FRAME_MS;
  const start = now();
  for (let frame = 1; frame <= frames; frame++) {
    const remaining = start + frame * FRAME_MS - now();
    if (remaining > 0) await wait(remaining);
    check();
    const progress = Math.max(frame / frames, (now() - start) / duration);
    if (progress >= 1) break;
    const eased = progress * progress * (3 - 2 * progress);
    await move({ x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased });
    check();
    // Skip expired intermediate frames instead of dispatching a burst after a stall.
    frame = Math.max(frame, Math.floor((now() - start) / FRAME_MS));
  }
  await move(to);
  check();
}
