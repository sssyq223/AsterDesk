import { describe, expect, it } from "vitest";
import { systemProxyUrl } from "./system-proxy-dispatcher.js";

describe("Chromium proxy resolution", () => {
  it.each([
    ["DIRECT", null],
    ["PROXY localhost:7897; DIRECT", "http://localhost:7897/"],
    ["HTTPS proxy.example:443", "https://proxy.example/"],
    ["SOCKS5 [::1]:1080", "socks5://[::1]:1080"],
    ["SOCKS old-proxy:1080; PROXY proxy.example:80", "http://proxy.example/"],
    ["DIRECT; PROXY proxy.example:80", null],
  ])("preserves route order: %s", (result, expected) => {
    expect(systemProxyUrl(result)).toBe(expected);
  });
  it.each(["", "SOCKS proxy:1080", "PROXY user:secret@proxy:80", "PROXY proxy:80/path"])(
    "rejects an unusable result without a direct fallback: %s", (result) => {
      expect(() => systemProxyUrl(result)).toThrow();
    },
  );
});
