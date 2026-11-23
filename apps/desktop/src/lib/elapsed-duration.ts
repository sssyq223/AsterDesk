/** Format elapsed seconds without letting minutes or hours overflow their unit. */
export function formatElapsedDuration(
  totalSeconds: number,
  t: (key: string, values: Record<string, number>) => string,
): string {
  const total = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const key = total >= 86400 ? "chat.turnDurationDays"
    : total >= 3600 ? "chat.turnDurationHours"
    : total >= 60 ? "chat.turnDurationMinutes" : "chat.turnDurationSeconds";
  return t(key, {
    days: Math.floor(total / 86400),
    hours: Math.floor(total / 3600) % 24,
    minutes: Math.floor(total / 60) % 60,
    seconds: total % 60,
  });
}
