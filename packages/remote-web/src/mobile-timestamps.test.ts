import { describe, expect, it, vi } from "vitest";
import { mobileClientHtml } from "./mobile-client";
import { mobileTimestampsScript } from "./mobile-timestamps";

const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
const source = script.slice(script.indexOf("function formatMessageTimestamp("), script.indexOf("function formatModelDisplayName("));

describe("mobile message timestamp formatting", () => {
  it("keeps relative days current and reuses formatter instances across history and deltas", () => {
    const create = vi.fn(function(options: Intl.DateTimeFormatOptions) { return new Intl.DateTimeFormat("zh-CN", options); });
    const DateTimeFormat = function(_locale: string, options: Intl.DateTimeFormatOptions) { return create(options); };
    const format = new Function("Intl", `${mobileTimestampsScript}${source};return formatMessageTimestamp;`)({DateTimeFormat});
    const value = new Date(2026, 11, 7, 12, 30, 45).toISOString();
    for (let i = 0; i < 100; i++) expect(format(value, new Date(2026, 11, 7, 14).getTime()).short).toBe("今天 12:30");
    expect(format(value, new Date(2026, 11, 8, 1).getTime()).short).toBe("昨天 12:30");
    expect(format(value, new Date(2026, 11, 9).getTime()).short).toMatch(/2026.*12.*07.*12:30/);
    expect(format("invalid")).toBeNull(); expect(format(value, NaN)).toBeNull();
    expect(format(value).dateTime).toBe(value);
    expect(create).toHaveBeenCalledTimes(3);
  });
});
