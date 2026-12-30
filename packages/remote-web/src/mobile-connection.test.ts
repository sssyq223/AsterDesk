import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionHarness } from "./test-support/mobile-connection-harness";
import { mobileClientHtml } from "./mobile-client";

describe("mobile transport connection recovery", () => {
  const fixtures: ReturnType<typeof connectionHarness>[] = [];
  const make = (options: Parameters<typeof connectionHarness>[0] = {}) => {
    const h = connectionHarness(options); fixtures.push(h); return h;
  };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01")); vi.spyOn(Math, "random").mockReturnValue(0.5); });
  afterEach(() => { for (const h of fixtures.splice(0)) h.dispose(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("retries a saved relay pairing until the desktop becomes available", async () => {
    const h = make({ mode: "relay", autoOpen: false });
    const attempt = h.connect().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    const socket = h.sockets[0];
    socket.readyState = 1;
    void socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify({ relay: "asterdesk-relay.v1", type: "peer.offline" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state()).toMatchObject({ state: "unreachable", blocked: false, connectionReady: false });
    expect(await attempt).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.sockets).toHaveLength(2);
    h.sockets[1].open();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state()).toMatchObject({ connectionReady: true, blocked: false });
  });

  it("starts a fresh relay handshake after the desktop peer leaves", async () => {
    const h = make({ mode: "relay" });
    await h.connect();
    expect(h.state().connectionReady).toBe(true);
    h.sockets[0].onmessage?.({ data: JSON.stringify({ relay: "asterdesk-relay.v1", type: "peer.left" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state().connectionReady).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.sockets).toHaveLength(2);
    expect(h.state()).toMatchObject({ connectionReady: true, blocked: false });
  });

  it("renders transient disconnection without telling the user to pair again", () => {
    const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
    const source = script.slice(script.indexOf("function renderDisconnectedHome(){"), script.indexOf("function renderProjectSelect(){"));
    for (const blocked of [false, true]) {
      const nodes = new Map<string, any>(), visits: string[] = [];
      const query = (id: string) => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); };
      new Function("$", "connectionControl", "setView", "openPairingDialog", `const sessions=[],connectionReady=false,hasConnected=true;${source};renderDisconnectedHome();`)(query, { blocked }, (view: string) => visits.push(view), () => visits.push("pair"));
      expect(query("#sessions").innerHTML).toContain(blocked ? "需要重新配对" : "正在恢复桌面连接");
      query("#emptyPair").onclick();
      expect(visits).toEqual(blocked ? ["settings", "pair"] : ["settings"]);
    }
  });

  it("opens LAN WebSocket directly without a pre-flight /v1/device-session fetch on normal connect", async () => {
    const h = make();
    await h.connect();
    expect(h.state().connectionReady).toBe(true);
    expect(h.sockets).toHaveLength(1);
    expect(h.fetcher).not.toHaveBeenCalled();
  });

  it("retries the first transient failure with bounded backoff and resets after success", async () => {
    const h = make({ hasConnected: false }); h.auth(503);
    await expect(h.connect()).rejects.toThrow();
    expect(h.state()).toMatchObject({ state: "unreachable", blocked: false, attempt: 1 });
    expect(vi.getTimerCount()).toBe(1);
    for (const delay of [1500, 3000, 6000, 12000, 15000]) {
      const before = h.fetcher.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1); expect(h.fetcher).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1); expect(h.fetcher).toHaveBeenCalledTimes(before + 1);
      expect(vi.getTimerCount()).toBe(1);
    }
    h.auth(200); await h.resume("online");
    expect(h.state()).toMatchObject({ state: "ready", blocked: false, attempt: 0, connectionReady: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps one attempt for duplicate lifecycle events and pauses retry while hidden/offline", async () => {
    const h = make(); h.auth(503); await h.connect().catch(() => {});
    h.document.hidden = true; h.pause(); await vi.advanceTimersByTimeAsync(60000);
    expect(h.fetcher).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    h.document.hidden = false; h.navigator.onLine = false; await h.resume("online");
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    h.navigator.onLine = true; h.auth(200);
    const socketsBefore = h.sockets.length;
    await Promise.all([h.resume("online"), h.resume("pageshow"), h.resume("visible")]);
    expect(h.sockets).toHaveLength(socketsBefore + 1); expect(h.state().connectionReady).toBe(true);
  });

  it("never calls a network error, timeout or 5xx expired credentials", async () => {
    const h = make(); h.fetchFails(new Error("network offline"));
    await h.connect().catch(() => {});
    expect(h.state()).toMatchObject({ blocked: false, state: "unreachable" });
    expect(h.nodes.get("#status").textContent).not.toMatch(/配对/);
    expect(h.nodes.get("#settingsConnectionHint").textContent).toContain("地址是否变化");
  });

  it("stops retry on confirmed 401 and resumes only after successful explicit re-pair", async () => {
    const h = make(); h.auth(401); await h.connect().catch(() => {});
    expect(h.state()).toMatchObject({ blocked: true, state: "auth" }); expect(vi.getTimerCount()).toBe(0);
    await expect(h.resume("online")).rejects.toMatchObject({ code: "DEVICE_AUTH_REQUIRED" });
    await vi.advanceTimersByTimeAsync(60000); expect(h.fetcher).toHaveBeenCalledTimes(1);
    h.auth(200); await h.connect({ reauthorized: true }); expect(h.state().connectionReady).toBe(true);
  });

  for (const mode of ["lan", "relay"] as const) {
    it(`${mode}: policy close does not reconnect and late old callbacks cannot close the new connection`, async () => {
      const h = make({ mode }); await h.connect(); const old = h.sockets[0]; old.drop(1008);
      expect(h.state().blocked).toBe(true); expect(vi.getTimerCount()).toBe(0);
      await h.connect({ reauthorized: true }); const current = h.state().ws;
      old.drop(1006); await old.onopen?.(); old.onerror?.();
      expect(h.state().ws).toBe(current); expect(h.state().connectionReady).toBe(true);
      if (mode === "relay") expect(h.fetcher).not.toHaveBeenCalled();
    });
  }

  it("reconnects a half-open socket after a bounded 2s ping without duplicate subscriptions", async () => {
    const h = make(); await h.connect();
    h.handle(method => method === "connection/ping" ? "NO_RESPONSE" : undefined);
    const work = h.resume("visible"); await vi.advanceTimersByTimeAsync(2000); await work;
    expect(h.sockets).toHaveLength(2); expect(h.state().connectionReady).toBe(true);
    expect(h.state().subscriptions).toBe(2); expect(h.state().pending).toBe(0);
    expect(h.snapshots).toHaveLength(2); expect(h.snapshots.every((v: any) => v.preserve)).toBe(true);
  });

  it("reconnects immediately when a stale socket closes mid-resume probe instead of waiting for backoff", async () => {
    const h = make(); await h.connect();
    h.handle(method => method === "connection/ping" ? "NO_RESPONSE" : undefined);
    const work = h.resume("visible");
    await vi.advanceTimersByTimeAsync(50);
    h.sockets[0].drop(1006);
    await work;
    expect(h.sockets).toHaveLength(2);
    expect(h.state().connectionReady).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("probes an idle foreground socket after 25s and reconnects if silent", async () => {
    const h = make(); await h.connect();
    h.handle(method => method === "connection/ping" ? "NO_RESPONSE" : undefined);
    await vi.advanceTimersByTimeAsync(25000);
    const probe = h.keepalive();
    await vi.advanceTimersByTimeAsync(3000);
    await probe;
    expect(h.sockets).toHaveLength(2);
    expect(h.state().connectionReady).toBe(true);
  });

  it("bounds session recovery under the same 20s handshake deadline", async () => {
    const h = make();
    h.handle(method => method === "session/attach" ? "NO_RESPONSE" : undefined);
    const work = h.connect().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(20000);
    expect((await work).message).toBe("建立桌面连接超时（恢复会话未完成）");
    expect(h.state()).toMatchObject({ connectionReady: false, state: "unreachable", blocked: false });
  });

  it("bounds opening sockets and retries without waiting forever for onopen", async () => {
    const h = make({ autoOpen: false }); const work = h.connect().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(20000);
    expect((await work).message).toBe('建立桌面连接超时（WebSocket 握手未完成）');
    expect(h.nodes.get('#settingsConnectionHint').textContent).toContain('WebSocket 握手未完成');
    expect(h.state()).toMatchObject({ connectionReady: false, state: "unreachable", blocked: false });
    expect(h.state().pending).toBe(0); expect(vi.getTimerCount()).toBe(1);
  });

  it("times out an initialize request and ignores its late response", async () => {
    const h = make(); h.handle(method => method === "connection/initialize" ? "NO_RESPONSE" : undefined);
    const work = h.connect().catch((error: Error) => error); await vi.advanceTimersByTimeAsync(20000);
    expect((await work).message).toBe('建立桌面连接超时（桌面初始化未完成）');
    expect(h.nodes.get('#settingsConnectionHint').textContent).toContain('桌面初始化未完成');
    expect(h.state().connectionReady).toBe(false); expect(h.state().pending).toBe(0);
    h.handle(null); await h.resume("manual");
    h.sockets[0].onmessage?.({ data: JSON.stringify({ id: 1, result: { capabilities: { stale: true } } }) });
    expect(h.state().connectionReady).toBe(true); expect(h.state().subscriptions).toBe(2);
  });

  it('reports malformed initialization data immediately instead of masking it as a timeout', async () => {
    const h = make(); h.handle(method => method === 'connection/initialize' ? 'NO_RESPONSE' : undefined);
    const work = h.connect().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    h.sockets[0].onmessage({ data: '{invalid-json' });
    expect((await work).message).toBe('桌面消息处理失败（桌面初始化）');
    expect(h.state()).toMatchObject({ blocked: false, pending: 0, connectionReady: false });
    expect(vi.getTimerCount()).toBe(1);
    h.handle(null); await h.resume('manual');
    expect(h.state().connectionReady).toBe(true);
  });

  it('keeps close code and connection stage without exposing the peer close reason', async () => {
    const h = make(); h.handle(method => method === 'connection/initialize' ? 'NO_RESPONSE' : undefined);
    const work = h.connect().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    h.sockets[0].drop(1006);
    expect((await work).message).toBe('桌面连接被关闭（桌面初始化，关闭码 1006）');
    expect(h.nodes.get('#settingsConnectionHint').textContent).toContain('关闭码 1006');
    expect(h.state()).toMatchObject({ blocked: false, pending: 0, connectionReady: false });
    h.handle(null); await h.resume('manual');
    expect(h.state().failure).toBe('');
  });
  it("does not overwrite a newly selected session when an old attach resolves", async () => {
    const h = make(); let release!: (v: any) => void;
    h.handle(method => method === "session/attach" ? new Promise(resolve => { release = resolve; }) : undefined);
    const work = h.connect(); await vi.advanceTimersByTimeAsync(0); h.choose("new", "settings");
    release({ session: { id: "s" }, snapshot: {} }); await work;
    expect(h.snapshots).toHaveLength(0); expect(h.state()).toMatchObject({ currentSession: "new", currentView: "settings" });
  });

  it("keeps the transport ready when the selected session was deleted while offline", async () => {
    const h = make({ view: "settings" });
    h.handle(method => { if (method === "session/attach") throw Object.assign(new Error("Session missing"), { code: "NOT_FOUND" }); });
    await h.connect();
    expect(h.state()).toMatchObject({ connectionReady: true, currentSession: null, currentView: "settings", blocked: false });
    expect(h.state().subscriptions).toBe(1); expect(vi.getTimerCount()).toBe(0);
    expect(h.state().pendingAttachments).toEqual([{ id: "file" }]);
    expect(h.notices.join(" ")).toContain("草稿已保留");
  });

  it("stops a live connection after an explicit authentication error from RPC", async () => {
    const h = make(); await h.connect();
    h.handle(method => { if (method === "connection/ping") throw Object.assign(new Error("Credential revoked"), { code: "UNAUTHENTICATED" }); });
    await h.resume("visible");
    expect(h.state()).toMatchObject({ blocked: true, state: "auth", connectionReady: false });
    expect(h.sockets).toHaveLength(1); expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps drafts, attachments and pending interactions and never replays turn/start on reconnect", async () => {
    const h = make(); await h.connect(); h.nodes.get("#composer").value = "unsent draft";
    h.sockets[0].drop(); await h.resume("online");
    expect(h.state().pendingAttachments).toEqual([{ id: "file" }]);
    expect(h.state().pendingInteractions).toEqual([{ id: "approval" }]);
    expect(h.nodes.get("#composer").value).toBe("unsent draft");
    expect(h.calls.filter(c => c.method === "turn/start")).toHaveLength(0);
  });

  it("falls back to LAN HTTP SSE+POST when WebSocket handshake stalls while HTTP is healthy", async () => {
    const h = make({ autoOpen: false, httpStream: true });
    const work = h.connect();
    await vi.advanceTimersByTimeAsync(3500);
    await work;
    expect(h.sockets).toHaveLength(1);
    expect(h.eventSources).toHaveLength(1);
    expect(h.state()).toMatchObject({ connectionReady: true, state: "ready", lanTransportMode: "http" });
    expect(h.calls.map(c => c.method)).toEqual(["connection/initialize", "notifications/initialized", "events/subscribe", "session/list", "session/attach", "events/subscribe"]);
    // Subsequent reconnects reuse HTTP stream directly without waiting on a stalled WebSocket.
    h.eventSources[0].onerror?.();
    await h.resume("manual");
    expect(h.sockets).toHaveLength(1);
    expect(h.eventSources).toHaveLength(2);
    expect(h.state()).toMatchObject({ connectionReady: true, state: "ready", lanTransportMode: "http" });
  });

  it("classifies 401 auth failure without opening HTTP stream when WebSocket stalls", async () => {
    const h = make({ autoOpen: false, httpStream: true });
    h.auth(401);
    const work = h.connect().catch((error: any) => error);
    await vi.advanceTimersByTimeAsync(3500);
    expect((await work).code).toBe("DEVICE_AUTH_REQUIRED");
    expect(h.eventSources).toHaveLength(0);
    expect(h.state()).toMatchObject({ blocked: true, state: "auth", lanTransportMode: "ws" });
  });

  it("treats server-sent HTTP stream close code 1008 as revocation", async () => {
    const h = make({ autoOpen: false, httpStream: true });
    const work = h.connect();
    await vi.advanceTimersByTimeAsync(3500);
    await work;
    h.eventSources[0].emit("close", JSON.stringify({ code: 1008, reason: "device revoked" }));
    expect(h.state()).toMatchObject({ blocked: true, state: "auth", connectionReady: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("persists HTTP stream preference across reloads while preserving it across transient offline outages", async () => {
    const storage = new Map<string, string>();
    const first = make({ autoOpen: false, httpStream: true, storage });
    const firstWork = first.connect();
    await vi.advanceTimersByTimeAsync(3500);
    await firstWork;
    expect(storage.get("asterdesk.lan.transport.v1")).toBe("http");

    // Full page reload connects directly over HTTP stream with zero WebSocket wait.
    const reloaded = make({ autoOpen: false, httpStream: true, storage });
    await reloaded.connect();
    expect(reloaded.sockets).toHaveLength(0);
    expect(reloaded.eventSources).toHaveLength(1);
    expect(reloaded.state()).toMatchObject({ connectionReady: true, lanTransportMode: "http" });

    // Transient desktop offline outage keeps the persisted HTTP preference for immediate recovery.
    const offline = make({ autoOpen: false, httpStream: true, storage });
    offline.fetchFails(new Error("offline"));
    await expect(offline.connect()).rejects.toThrow();
    expect(storage.get("asterdesk.lan.transport.v1")).toBe("http");
    offline.fetchFails(null);
    await offline.resume("manual");
    expect(offline.sockets).toHaveLength(0);
    expect(offline.state()).toMatchObject({ connectionReady: true, lanTransportMode: "http" });

    // If desktop HTTP is healthy but the stream endpoint is unsupported, reset back to WebSocket.
    const legacy = make({ autoOpen: true, httpStream: true, httpStreamError: true, storage });
    await expect(legacy.connect()).rejects.toThrow();
    expect(storage.has("asterdesk.lan.transport.v1")).toBe(false);
    expect(legacy.state().lanTransportMode).toBe("ws");
    await legacy.resume("manual");
    expect(legacy.sockets).toHaveLength(1);
    expect(legacy.state()).toMatchObject({ connectionReady: true, lanTransportMode: "ws" });
  });
});
