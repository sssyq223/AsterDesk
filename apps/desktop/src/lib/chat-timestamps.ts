export type ChatTimestamp = { dateTime: string; short: string; full: string };

type Formatters = {
  calendar: Intl.DateTimeFormat;
  clock: Intl.DateTimeFormat;
  date: Intl.DateTimeFormat;
  full: Intl.DateTimeFormat;
  relative: Intl.RelativeTimeFormat;
};
const cache = new Map<string, Formatters>();
function formatters(locale: string, timeZone?: string): Formatters {
  const key = JSON.stringify([locale, timeZone]);
  const cached = cache.get(key);
  if (cached) return cached;
  let language = locale;
  try { new Intl.DateTimeFormat(language); } catch { language = "en"; }
  const zone = timeZone ? { timeZone } : {};
  const result = {
    calendar: new Intl.DateTimeFormat("en-US", { ...zone, year: "numeric", month: "2-digit", day: "2-digit" }),
    clock: new Intl.DateTimeFormat(language, { ...zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    date: new Intl.DateTimeFormat(language, { ...zone, year: "numeric", month: "2-digit", day: "2-digit" }),
    full: new Intl.DateTimeFormat(language, { ...zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" }),
    relative: new Intl.RelativeTimeFormat(language, { numeric: "auto" }),
  };
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  cache.set(key, result);
  return result;
}

/** Recorded instants only. Local calendar days (not elapsed 24h) handle DST. */
export function formatChatTimestamp(value: string | undefined | null, locale = "zh-CN", options: { now?: number; timeZone?: string } = {}): ChatTimestamp | null {
  if (!value?.trim()) return null;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  const date = new Date(millis);
  const now = new Date(options.now ?? Date.now());
  if (!Number.isFinite(now.getTime())) return null;
  const fmt = formatters(locale, options.timeZone);
  const calendarDay = (instant: Date) => {
    const parts = fmt.calendar.formatToParts(instant);
    const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
    return Date.UTC(part("year"), part("month") - 1, part("day"));
  };
  const days = Math.round((calendarDay(date) - calendarDay(now)) / 86_400_000);
  const label = days === 0 || days === -1 ? fmt.relative.format(days, "day") : fmt.date.format(date);
  return { dateTime: date.toISOString(), short: `${label} ${fmt.clock.format(date)}`, full: fmt.full.format(date) };
}
