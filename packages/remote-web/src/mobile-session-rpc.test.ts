import { afterEach, describe, expect, it, vi } from "vitest";
import { mobileClientHtml } from "./mobile-client";

function rpcHarness(mode: "lan" | "relay", send: (body: string) => Promise<void> = async () => {}) {
  const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }).match(/<script>([\s\S]*)<\/script>/)![1];
  const start = source.indexOf("function rpc("), end = source.indexOf("async function subscribeHost(", start);
  if (start < 0 || end < 0) throw new Error("Missing RPC boundaries");
  const responseStart = source.indexOf("        if(message.id&&pending.has(message.id)){");
  const responseEnd = source.indexOf("        if(message.id&&message.method==='approval/request')", responseStart);
  if (responseStart < 0 || responseEnd < 0) throw new Error("Missing RPC response boundaries");
  return new Function("send", `const WebSocket={OPEN:1},ws={readyState:1},pending=new Map(),sent=[];let rpcId=1;
    const sendSocket=(_,body)=>{sent.push(JSON.parse(body));return send(body)};
    ${source.slice(start, end)}
    return {call,pending,sent,socket:ws,close:()=>rejectSocketPending(ws,new Error('closed')),
      reply:(id,result,error)=>{const socket=ws,message={id,result,error};${source.slice(responseStart, responseEnd)}}};`)(send);
}

afterEach(() => { vi.useRealTimers(); });

describe("mobile session loading RPC lifetime", () => {
  for (const mode of ["lan", "relay"] as const) {
    for (const method of ["session/attach", "session/history", "events/subscribe"]) {
      it(`${mode}: ${method} times out and ignores a late response`, async () => {
        vi.useFakeTimers();
        const api = rpcHarness(mode), outcome = api.call(method).catch((error: Error) => error.message);
        expect(api.pending.size).toBe(1);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await outcome).toBe("加载超时，请检查连接后重试");
        expect(api.pending.size).toBe(0);
        api.reply(1, { stale: true });
        expect(vi.getTimerCount()).toBe(0);
        const retry = api.call(method);
        api.reply(2, { ok: true });
        expect(await retry).toEqual({ ok: true });
        expect(vi.getTimerCount()).toBe(0);
      });
    }
    it(`${mode}: releases a subscription acknowledged after its request timed out`, async () => {
      vi.useFakeTimers();
      const api = rpcHarness(mode), outcome = api.call("events/subscribe").catch(() => null);
      await vi.advanceTimersByTimeAsync(30_000); await outcome;
      api.reply(1, { subscriptionId: "expired-sub" });
      expect(api.sent.at(-1)).toMatchObject({ method: "events/unsubscribe", params: { subscriptionId: "expired-sub" } });
      api.reply(api.sent.at(-1).id, {});
      expect(api.pending.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    });
    it(`${mode}: replies and server errors release their timers`, async () => {
      vi.useFakeTimers();
      const api = rpcHarness(mode), success = api.call("session/attach");
      api.reply(1, { ok: true }); expect(await success).toEqual({ ok: true });
      const failure = api.call("session/history");
      const assertion = expect(failure).rejects.toThrow("server error");
      api.reply(2, null, new Error("server error")); await assertion;
      expect(api.pending.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    });
    it(`${mode}: disconnect and send failure release pending requests and timers`, async () => {
      vi.useFakeTimers();
      const api = rpcHarness(mode), failure = api.call("session/attach");
      const closed = expect(failure).rejects.toThrow("closed"); api.close(); await closed;
      expect(api.pending.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
      const broken = rpcHarness(mode, async () => { throw new Error("send failed"); });
      await expect(broken.call("session/attach")).rejects.toThrow("send failed");
      expect(broken.pending.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    });
    it(`${mode}: does not apply a loading timeout to sending a turn`, async () => {
      vi.useFakeTimers();
      const api = rpcHarness(mode), turn = api.call("turn/start");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000); expect(api.pending.size).toBe(1);
      api.reply(1, { turnId: "t" }); expect(await turn).toEqual({ turnId: "t" });
    });
  }
});
