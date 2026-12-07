import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mobileClientHtml } from "./mobile-client";

const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function fixture() {
  const begin = script.indexOf("function createLanHttpSocket(");
  const end = script.indexOf("async function establishMobileConnection(", begin);
  class Stream {
    static current: Stream;
    onerror?: () => void;
    listeners = new Map<string, (event: { data: string }) => void>();
    constructor() { Stream.current = this; }
    addEventListener(name: string, listener: (event: { data: string }) => void) { this.listeners.set(name, listener); }
    close = vi.fn();
  }
  const fetcher = vi.fn<typeof fetch>();
  const socket = new Function("WebSocket", "EventSource", "fetch", `${script.slice(begin, end)};return createLanHttpSocket();`)(
    { CONNECTING: 0, OPEN: 1, CLOSED: 3 }, Stream, fetcher,
  );
  const closed = vi.fn(); socket.onclose = closed;
  Stream.current.listeners.get("ready")!({ data: JSON.stringify({ streamId: "fixture" }) });
  return { socket, fetcher, closed };
}

describe("LAN HTTP transport lifetime", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it("returns a send receipt, keeps frames ordered, and releases the next frame after acceptance", async () => {
    const h = fixture();
    let accept!: (value: Response) => void;
    h.fetcher.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    h.fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const first = h.socket.send("initialize");
    const next = h.socket.send("subscribe");
    expect(first).toBeInstanceOf(Promise);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    accept(new Response(null, { status: 204 }));
    await Promise.all([first, next]);
    expect(h.fetcher.mock.calls.map(([, init]) => init?.body)).toEqual(["initialize", "subscribe"]);
  });

  it("bounds a stalled POST, rejects queued work, and never sends that work on another stream", async () => {
    const h = fixture();
    h.fetcher.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const first = Promise.resolve(h.socket.send("held")).catch(error => error);
    const next = Promise.resolve(h.socket.send("turn/start")).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBeInstanceOf(Error);
    expect(await next).toBeInstanceOf(Error);
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    expect(h.closed).toHaveBeenCalledTimes(1);
    expect(h.socket.readyState).toBe(3);
  });

  it("aborts an in-flight POST and rejects it when background recovery replaces the transport", async () => {
    const h = fixture();
    let sendSignal: AbortSignal | null | undefined;
    h.fetcher.mockImplementation((_url, init) => {
      if (String(_url).endsWith("/close")) return Promise.resolve(new Response(null, { status: 204 }));
      sendSignal = init?.signal;
      return new Promise((_resolve, reject) => sendSignal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    });
    const sending = Promise.resolve(h.socket.send("old-frame")).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    h.socket.close();
    expect(sendSignal?.aborted).toBe(true);
    expect(await sending).toBeInstanceOf(Error);
    expect(h.closed).not.toHaveBeenCalled();
  });
});
