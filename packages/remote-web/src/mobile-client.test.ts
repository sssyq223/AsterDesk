import { describe, expect, it } from "vitest";
import { transformSync } from "esbuild";

import { mobileClientHtml } from "./mobile-client";

function scriptFrom(html: string): string {
  return html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
}

describe("mobile client profiles", () => {
  it("keeps pairing as the third row of the connection card in both transports", () => {
    for (const mode of ["lan", "relay"] as const) {
      const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode });
      expect(html).toContain('id="settingsTransport">--</span></div></div>\'');
      expect(html).toContain('+\'<button id="settingsPair" class="mobile-setting-row pair-setting"');
      expect(html).toContain('<span class="mobile-setting-copy"><strong>配对桌面</strong><span>');
      expect(html).toContain('.mobile-setting-row{display:flex;align-items:center;gap:12px;min-height:64px;padding:12px 14px}');
      expect(html).toContain("const pair=$('#settingsPair');if(pair)pair.onclick=openPairingDialog;");
    }
  });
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

  it("keeps context usage in the composer toolbar when the session sheet mounts controls", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    const script = scriptFrom(html);
    const start = script.indexOf("function mountSheetControls()");
    const end = script.indexOf("function chatSheetOpen()", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const source = script.slice(start, end);
    const nodes = new Map<string, any>();
    const query = (selector: string) => {
      if (!nodes.has(selector)) nodes.set(selector, { selector, parentElement: null, appendChild(child: any) { child.parentElement = this; } });
      return nodes.get(selector);
    };
    const document = { querySelector: query };
    const context = query("#context");
    const panel = query("#contextPanel");
    new Function("document", `${source};mountSheetControls()`)(document);
    expect(context.parentElement).toBeNull();
    expect(panel.parentElement).toBeNull();
    expect(query("#permissionControl").parentElement).toBe(query('[data-slot="permission"]'));
    expect(query("#modelThinkingControl").parentElement).toBe(query('[data-slot="model"]'));
    expect(html).toContain('data-slot="permission"');
    expect(html).toContain('data-slot="model"');
    expect(html).not.toContain('data-slot="context"');
  });

  it("renders the context percentage and ring on the composer control", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    const script = scriptFrom(html);
    const start = script.indexOf("function renderContext(){");
    const end = script.indexOf("function renderPendingAttachments(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const nodes = new Map<string, any>();
    const query = (selector: string) => {
      if (!nodes.has(selector)) nodes.set(selector, { dataset: {}, style: { setProperty(name: string, value: string) { this[name] = value; } }, textContent: "" });
      return nodes.get(selector);
    };
    const render = new Function("$", `let remoteContextUsage=null;const selectedModel=()=>({contextWindow:100000}),latestUsage=()=>({inputTokens:45000}),formatTokens=String;${script.slice(start, end)};return renderContext`)(query);
    render();
    expect(query("#contextValue").textContent).toBe("55%");
    expect(query("#contextRing").style["--context-percent"]).toBe("55%");
    expect(query("#contextPercent").textContent).toBe("55%");
    expect(query("#contextMeter").style.width).toBe("55%");
  });
});
