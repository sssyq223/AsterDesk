export function fitsDay(start: number, minutes: number, timeZone: string) {
  try {
    const date = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
    return date.format(start) === date.format(start + minutes * 60_000);
  } catch {
    // A desktop zone unknown to this browser is not the phone's local zone.
    return false;
  }
}

export function clock(at: number, timeZone: string) {
  try {
    return new Date(at).toLocaleTimeString("zh-CN", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  } catch {
    return new Date(at).toISOString().slice(11, 16) + " UTC";
  }
}
