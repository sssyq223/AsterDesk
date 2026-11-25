import { describe, expect, it } from "vitest";
import { transformSync } from "esbuild";

import { mobileClientHtml } from "./mobile-client";

function scriptFrom(html: string): string {
  return html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
}

describe("mobile client profiles", () => {
  it("keeps each style block valid when removing legacy transcript overrides", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    for (const [, css] of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
      const result = transformSync(css, { loader: "css", logLevel: "silent" });
      expect(result.warnings.filter(warning => warning.id === "css-syntax-error")).toEqual([]);
    }
  });
  it("emits valid JavaScript for both transports", () => {
    for (const mode of ["lan", "relay"] as const) {
      const script = scriptFrom(mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }));
      expect(script).not.toBe("");
      expect(() => new Function(script)).not.toThrow();
    }
  });

  it("keeps relay credentials out of URLs and encrypts RACP frames", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "relay" });
    expect(html).toContain("asterdesk.e2ee.v1");
    expect(html).toContain("AES-GCM");
    expect(html).toContain("claimRelayFromHash(hash=location.hash)");
    expect(html).toContain("new URLSearchParams(hash.slice(1))");
    expect(html).toContain("claimRelayFromHash(pairingRelayHash(token))");
    expect(html).toContain("asterdesk.relay.device-id.v1");
    expect(html).toContain("previousPairId");
    expect(html).not.toContain("hostToken");
  });

  it("waits for the desktop relay peer before sending RACP initialization", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "relay" });
    expect(html).toContain("peer.online");
    expect(html).toContain("peer.joined");
    expect(html.indexOf("await Promise.race([relayPeerReady")).toBeLessThan(html.indexOf("connection/initialize"));
  });
});
