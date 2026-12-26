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
    expect(query("#composer").style["--pi-context-used-ratio"]).toBe("0.45");
  });

  it("keeps the sheet triggers interactive while a turn is running", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    const script = scriptFrom(html);
    const start = script.indexOf("function renderControlMenus(");
    const end = script.indexOf("function renderComposerControls(){", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const source = script.slice(start, end);
    const nodes = new Map<string, any>();
    const node = () => ({ disabled: false, innerHTML: "", value: "", textContent: "", appendChild() {}, replaceChildren() {}, classList: { toggle() {}, add() {} } });
    const $ = (selector: string) => {
      if (!nodes.has(selector)) nodes.set(selector, node());
      return nodes.get(selector);
    };
    const closed: string[] = [];
    const models = [{ providerId: "p", modelId: "m", label: "M", thinkingLevels: ["high"] }];
    const run = (disabled: boolean) => {
      new Function(
        "$", "PERMISSION_LABELS", "THINKING_LABELS", "menuOption", "renderModelMenu", "formatModelDisplayName", "models",
        "currentSessionMeta", "newConversationConfig", "closeControlMenus",
        `${source};renderControlMenus(null,["high"],"ask",${disabled})`,
      )(
        $, { ask: "ask", auto: "auto" }, { high: "high" },
        () => ({ classList: { add() {} } }), () => {}, (value: string) => value,
        models, { id: "s1", permissionMode: "ask", thinkingLevel: "high" }, {},
        () => closed.push("close"),
      );
    };
    run(false);
    expect($("#permissionTrigger").disabled).toBe(false);
    expect($("#modelThinkingTrigger").disabled).toBe(false);
    expect(closed).toEqual([]);
    run(true);
    expect($("#permissionTrigger").disabled).toBe(true);
    expect($("#modelThinkingTrigger").disabled).toBe(true);
    expect(closed).toEqual(["close"]);
    expect(script).toContain("const disabled=controlsDisabled||turnState.active");
    expect(script).toContain("renderControlMenus(chosen,levels,permissionMode,controlsDisabled)");
  });

  it("applies approval changes immediately and defers model changes until the turn ends", async () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    const script = scriptFrom(html);
    const start = script.indexOf("function queuePendingSessionConfiguration(");
    const end = script.indexOf("function sha256Bytes(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const source = script.slice(start, end);
    const calls: Array<{ method: string; params: any }> = [];
    const toasts: string[] = [];
    const pending = new Map<string, any>();
    const sessions = [{ id: "s1", modelId: "m1", permissionMode: "ask" }];
    const turnState: any = { active: true };
    const currentSessionMeta: any = { id: "s1", modelId: "m1", permissionMode: "ask" };
    const call = async (method: string, params: any) => {
      calls.push({ method, params });
      await Promise.resolve();
      return { session: { id: "s1", ...params } };
    };
    const sandbox = new Function(
      "pendingSessionConfigurations", "sessions", "currentSessionMeta", "sessionSelection", "turnState", "call",
      "renderComposerControls", "renderTranscript", "showToast", "newConversationConfig", "currentSession",
      `${source};return {configureSession,flushPendingSessionConfiguration}`,
    )(
      pending, sessions, currentSessionMeta, "sel", turnState, call,
      () => {}, () => {}, (message: string) => toasts.push(message), {}, "s1",
    );
    await sandbox.configureSession({ permissionMode: "auto" }, "审批模式");
    expect(calls).toEqual([{ method: "session/configure", params: { sessionId: "s1", permissionMode: "auto" } }]);
    expect(pending.size).toBe(0);
    await sandbox.configureSession({ modelId: "m2" }, "模型");
    expect(calls).toHaveLength(1);
    expect(pending.get("s1")).toEqual({ modelId: "m2" });
    expect(sessions[0].modelId).toBe("m2");
    expect(toasts[toasts.length - 1]).toContain("本轮结束后生效");
    turnState.active = false;
    await sandbox.flushPendingSessionConfiguration("s1");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ method: "session/configure", params: { sessionId: "s1", modelId: "m2" } });
    expect(pending.size).toBe(0);
  });

  it("flushes a deferred configuration when the turn finishes", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    const script = scriptFrom(html);
    const start = script.indexOf("function finishTimer(");
    const end = script.indexOf("function positionCompactionMessages(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const flushed: string[] = [];
    const turnState: any = { active: true, startedAt: 1 };
    new Function(
      "turnState", "currentSession", "currentSessionMeta", "activeTurnId", "timerHandle", "clearInterval",
      "serverNow", "renderTranscript", "renderComposerControls", "flushPendingSessionConfiguration",
      `${script.slice(start, end)};finishTimer("done",2)`,
    )(
      turnState, "s1", { id: "s1" }, "turn-1", null, () => {}, () => 2, () => {}, () => {}, (sessionId: string) => flushed.push(sessionId),
    );
    expect(flushed).toEqual(["s1"]);
    expect(turnState.active).toBe(false);
  });
});
