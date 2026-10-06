import { describe, expect, it } from "vitest";

import { mobileClientHtml } from "./mobile-client";

function scriptFrom(html: string): string {
  return html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
}

describe("mobile client profiles", () => {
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
    expect(html).toContain("location.hash.slice(1)");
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
