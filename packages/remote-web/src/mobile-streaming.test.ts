import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";

function harness(mode: "lan" | "relay", frame?: (callback: () => void) => void) {
 const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode });
 const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
 const section = (start: string, end: string) => {
  const a = script.indexOf(start), b = script.indexOf(end, a + start.length);
  if (a < 0 || b < a) throw new Error("Missing streaming function boundary");
  return script.slice(a, b);
 };
 return new Function('requestAnimationFrame',
  section("// These shared presentation", "const PINNED_SESSIONS_KEY=") +
  "const text=value=>value==null?'':String(value),transcript=new Map(),hasMoreHistory=false,currentSession='s',turnState={active:true};const paints=[];" +
  "function renderTranscript(){paints.push([...transcript.values()].filter(visibleMessage).map(m=>m.text).join(''));}function trackVisibleTurnBoundary(){}" +
  section("function messageText(", "function formatElapsed(") +
  section("function applyMessageEvent(", "function rpc(") +
  "return {html:" + JSON.stringify(html.slice(0, html.indexOf('<script>'))) + ",paints,get:()=>transcript.get('answer'),notify(kind,event){handleSessionEvent({scope:'session',sessionId:'s',kind,payload:{event}})}};"
 )(frame);
}
const identity = { id: "answer", role: "assistant", content: "", createdAt: "2026-11-23T10:00:00Z" };
describe.each(["lan", "relay"] as const)("%s mobile streaming", mode => {
 it("applies a burst immediately but paints once on the next frame without losing text", () => {
  const frames: Array<() => void> = [];
  const api = harness(mode, callback => { frames.push(callback); });
  for (const deltaText of ["第一段", "第二段", "第三段"])
   api.notify("item.delta", { type: "message_update", stream: "delta", message: identity, deltaText });
  expect(api.get().text).toBe("第一段第二段第三段");
  expect(api.paints).toEqual([]);
  expect(frames).toHaveLength(1);
  frames.shift()!();
  expect(api.paints).toEqual(["第一段第二段第三段"]);
 });
 it("shows every text delta before message_end, including when the start frame was missed", () => {
  const api = harness(mode);
  for (const deltaText of ["第一段", "正在输出", "，尚未结束。"])
   api.notify("item.delta", { type: "message_update", stream: "delta", message: identity, deltaText });
  expect(api.paints).toEqual(["第一段", "第一段正在输出", "第一段正在输出，尚未结束。"]);
  expect(api.get().status).toBe("streaming");
  api.notify("item.completed", { type: "message_end", message: { ...identity, content: "第一段正在输出，尚未结束。", status: "complete" } });
  expect(api.get().text).toBe("第一段正在输出，尚未结束。");
  expect(api.get().status).toBe("complete");
 });
 it("retains model metadata and applies independent text/thinking resets", () => {
  const api = harness(mode);
  api.notify("item.started", { type: "message_start", message: { ...identity, modelId: "model", providerId: "provider", thinking: "原思考" } });
  api.notify("item.delta", { type: "message_update", stream: "delta", message: identity, deltaText: "旧正文" });
  api.notify("item.delta", { type: "message_update", stream: "delta", message: identity, resetText: true, deltaText: "替换正文" });
  expect(api.get()).toMatchObject({ text: "替换正文", thinking: "原思考", modelId: "model", providerId: "provider" });
  api.notify("item.delta", { type: "message_update", stream: "delta", message: identity, resetThinking: true, deltaThinking: "新思考" });
  expect(api.get()).toMatchObject({ text: "替换正文", thinking: "新思考" });
  api.notify("item.delta", { type: "message_update", stream: "delta", message: identity, resetText: true });
  expect(api.get().text).toBe("");
 });
 it("replaces snapshot updates without duplicating their full text", () => {
  const api = harness(mode);
  for (const content of ["快", "快照", "快照更新"]) api.notify("item.delta", { type: "message_update", message: { ...identity, content } });
  expect(api.paints).toEqual(["快", "快照", "快照更新"]);
 });
 it("does not draw a rectangular cursor after streaming text", () => {
  expect(harness(mode).html).not.toContain('.message-row.streaming .message-text:after{content:""');
 });
});
