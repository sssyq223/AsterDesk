import { describe, expect, it } from "vitest";
import { SessionOrder } from "../browser/session-order.js";
import { mobileClientHtml } from "./mobile-client.js";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 25, 9, minute)).toISOString();
const session = (id: string, minute: number) => ({ id, createdAt: at(0), updatedAt: at(minute), lastTurnStartedAt: at(minute), status: "running" });
const ids = (sessions: { id: string }[]) => sessions.map(session => session.id);
function storage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

describe("mobile session order", () => {
  it("keeps interleaved tools, replies, retries and completion in the original turn order", () => {
    const order = new SessionOrder(), a = session("a", 1), b = session("b", 2);
    expect(ids(order.sort([a, b]))).toEqual(["b", "a"]);
    for (let minute = 3; minute < 20; minute++) {
      const result = order.sort([{ ...a, updatedAt: at(minute), activity: { kind: "tools" } }, { ...b, updatedAt: at(minute - 1), status: "idle" }]);
      expect(ids(result)).toEqual(["b", "a"]);
      expect(result[1]).toMatchObject({ listOrderAt: at(1), updatedAt: at(minute), activity: { kind: "tools" } });
    }
  });

  it("moves a session once for a new turn and ignores queued work and older snapshots", () => {
    const order = new SessionOrder(), a = session("a", 1), b = session("b", 2);
    order.sort([a, b]);
    expect(ids(order.sort([{ ...a, updatedAt: at(3), queuedTurnIds: ["queued"] }, b]))).toEqual(["b", "a"]);
    expect(ids(order.sort([{ ...a, lastTurnStartedAt: at(4) }, b]))).toEqual(["a", "b"]);
    expect(order.sort([a, { ...b, updatedAt: at(5) }])[0].listOrderAt).toBe(at(4));
  });

  it("preserves legacy anchors and completed turn times across page reloads", () => {
    const saved = storage(), a = session("a", 1), legacy = { id: "legacy", createdAt: at(0), updatedAt: at(2) };
    const first = new SessionOrder(saved);
    expect(ids(first.sort([a, legacy]))).toEqual(["legacy", "a"]);
    const reloaded = new SessionOrder(saved);
    const next = reloaded.sort([{ ...a, status: "idle", updatedAt: at(9) }, { ...legacy, updatedAt: at(10) }]);
    expect(ids(next)).toEqual(["legacy", "a"]);
    expect(next.map(item => item.listOrderAt)).toEqual([at(2), at(1)]);
    expect(reloaded.sort([{ ...legacy, lastTurnStartedAt: at(11) }, a])[0].listOrderAt).toBe(at(11));
  });

  it("replaces a legacy fallback with the actual turn start even when it is earlier", () => {
    const order = new SessionOrder(), legacy = { id: "legacy", createdAt: at(0), updatedAt: at(9) };
    order.sort([legacy]);
    expect(order.sort([{ ...legacy, lastTurnStartedAt: at(1) }])[0].listOrderAt).toBe(at(1));
  });

  it("breaks equal timestamps by id and handles invalid timestamps and disabled storage", () => {
    const order = new SessionOrder({ getItem() { throw new Error("disabled"); }, setItem() { throw new Error("disabled"); } });
    expect(ids(order.sort([session("b", 1), session("a", 1)]))).toEqual(["a", "b"]);
    expect(ids(order.sort([session("a", 1), session("b", 1)]))).toEqual(["a", "b"]);
    expect(order.sort([{ id: "invalid", createdAt: "invalid", updatedAt: "invalid" }])[0].listOrderAt).toBe(new Date(0).toISOString());
  });

  it.each(["lan", "relay"] as const)("uses the stable sorter in the %s catalog refresh while retaining live activity", async mode => {
    const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }).match(/<script>([\s\S]*)<\/script>/)![1];
    const previews = script.slice(script.indexOf("const recentHistory="), script.indexOf("const eventDelivery="));
    const refresh = script.slice(script.indexOf("async function refresh(){"), script.indexOf("async function createSession(){"));
    const order = new SessionOrder();
    const run = new Function("AsterDeskSidebar", `let sessions=[],projects=[],models=[],ws={},catalogRefreshSequence=0,activityVersion=0,activityUpdates=new Map(),appearanceSnapshot,sidebarSnapshot,currentSession=null;let records=[];const paintMobileTheme=()=>{},renderMobilePreferences=()=>{},renderProjectSelect=()=>{},renderProjects=()=>{},renderComposerControls=()=>{};const call=async method=>method==='session/list'?{sessions:records}:{projects:[],models:[]};${previews};${refresh};const cache=new Map();recentHistory.set(ws,cache);return {cache,async refresh(next){records=next;await refresh();return sessions}};`)({ orderSessions: (records: Parameters<SessionOrder["sort"]>[0]) => order.sort(records) });
    const a = session("a", 1), b = session("b", 2);
    expect(ids(await run.refresh([a, b]))).toEqual(["b", "a"]);
    run.cache.set("a", {}); run.cache.set("removed", {});
    const updated = await run.refresh([{ ...a, updatedAt: at(9), activity: { kind: "assistant", text: "new preview" } }, b]);
    expect(ids(updated)).toEqual(["b", "a"]);
    expect(updated[1].activity.text).toBe("new preview");
    expect([...run.cache.keys()]).toEqual(["a"]);
    expect(ids(await run.refresh([{ ...a, lastTurnStartedAt: at(10) }, b]))).toEqual(["a", "b"]);
  });
});
