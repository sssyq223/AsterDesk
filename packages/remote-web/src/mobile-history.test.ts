import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";
const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string): string {
 const a = script.indexOf(start), b = script.indexOf(end, a + start.length);
 if (a < 0 || b < 0) throw new Error("Missing history function boundary");
 return script.slice(a, b);
}
describe("mobile complete history turns", () => {
  function historyApi(rpc: (...args: any[]) => any) {
    return new Function("call", "normalizeItem", section("async function completeHistoryTurn(", "async function loadOlderHistory(") + "return completeHistoryTurn;")(rpc, (item: any) => item.content || item);
  }
  it("loads a complete user turn even when tools span several history pages", async () => {
    const requests: any[] = [];
    const pages = [
      { items: [{ id: "t1", role: "tool" }, { id: "t2", role: "tool" }], hasMore: true },
      { items: [{ id: "old", role: "assistant" }, { id: "u", role: "user" }, { id: "a1", role: "assistant" }], hasMore: false },
    ];
    const complete = historyApi(async (_method, params) => { requests.push(params); return pages.shift(); });
    const result = await complete({ items: [{ id: "a2", role: "assistant" }], hasMore: true }, "s1", () => true);
    expect(result.items.map((item: any) => item.id)).toEqual(["u", "a1", "t1", "t2", "a2"]);
    expect(result.hasMore).toBe(true);
    expect(requests.map(request => request.beforeItemId)).toEqual(["a2", "t1"]);
  });
  it("leaves complete turns untouched and does not treat steering as the turn request", async () => {
    let pulls = 0;
    const complete = historyApi(async () => { pulls++; return { items: [{ id: "u", content: { role: "user" } }], hasMore: false }; });
    const page = { items: [{ id: "u", role: "user" }, { id: "a", role: "assistant" }], hasMore: true };
    expect(await complete(page, "s1", () => true)).toEqual(page);
    expect(pulls).toBe(0);
    const steering = await complete({ items: [{ id: "steer", content: { role: "user", steering: true } }], hasMore: true }, "s1", () => true);
    expect(steering.items.map((item: any) => item.id)).toEqual(["u", "steer"]);
  });
  it("deduplicates page overlap and discards completion after switching sessions", async () => {
    const complete = historyApi(async () => ({ items: [{ id: "u", role: "user" }, { id: "a", role: "assistant" }], hasMore: false }));
    const page = { items: [{ id: "a", role: "assistant" }], hasMore: true };
    expect((await complete(page, "s1", () => true)).items.map((item: any) => item.id)).toEqual(["u", "a"]);
    expect(await complete(page, "s1", () => false)).toBeNull();
  });
  it("stops when history ends and rejects a cursor that cannot advance", async () => {
    const page = { items: [{ id: "a", role: "assistant" }], hasMore: true };
    expect(await historyApi(async () => ({ items: [], hasMore: false }))(page, "s1", () => true)).toEqual({ ...page, hasMore: false });
    await expect(historyApi(async () => page)(page, "s1", () => true)).rejects.toThrow("历史消息分页未前进");
  });
});
