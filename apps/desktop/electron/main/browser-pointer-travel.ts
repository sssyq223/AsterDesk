export type BrowserPointerPoint = { x: number; y: number };

/** Pace input and its marker together; never animate ahead of actual dispatch. */
export async function travelBrowserPointer(
  from: BrowserPointerPoint | undefined,
  to: BrowserPointerPoint,
  check: () => void,
  move: (point: BrowserPointerPoint) => Promise<void>,
  wait: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 16)),
): Promise<void> {
  const distance = from ? Math.hypot(to.x - from.x, to.y - from.y) : 0;
  // Unknown positions start at the destination, never from an off-screen marker.
  const steps = from ? Math.min(12, Math.ceil(distance / 8)) : 1;
  for (let step = 1; step <= Math.max(1, steps); step++) {
    check();
    if (steps > 1) await wait();
    check();
    const progress = step / Math.max(1, steps);
    const eased = progress * progress * (3 - 2 * progress);
    await move(from && step < steps
      ? { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased }
      : to);
    check();
  }
}
