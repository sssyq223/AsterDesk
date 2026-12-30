import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MobileSubagents } from "../browser/subagents.js";
import { projectMobileActivityParts } from "../browser/activity-parts.js";
import { mobileClientHtml } from "./mobile-client.js";
import { applyMessageUpdate, isUserQueuedPrompt, sessionMessageDisplayText } from "@asterdesk/shared";
import { groupHistoryTurns } from "../browser/history";

const task = { id: "task", role: "tool", toolCallId: "call", toolName: "functions.Task", toolStatus: "success", createdAt: new Date(1000).toISOString(), toolArgs: { agent: "explorer", description: "Check mobile UI", task: "Investigate" }, toolResult: { details: { delegationId: "d1", agent: "explorer", status: "running", startedAt: 1000 } } };
function render(messages = [task], active = true, now = 78000) {
  return renderToStaticMarkup(createElement(MobileSubagents, {
    tasks: [task], messages, active,
    clock: { now: () => now, subscribe: () => () => {} },
    modelLabel: () => "", renderMessages: () => null,
  }));
}
describe("mobile subagent presentation", () => {
  it("keeps a launched background Task live after the parent tool returns", () => {
    const html = render();
    expect(html).toContain("子智能体正在工作");
    expect(html).toContain("1m 17s");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("mobile-subagent-entry");
    expect(html).toContain("tool-activity-group has-subagents");
    expect(html).not.toContain("<dialog");
    expect(html).toContain("Check mobile UI");
    expect(html).toContain("运行中");
  });
  it("uses lifecycle results across activity groups and freezes settled timing", () => {
    const wait = { ...task, id: "wait", toolName: "TaskWait", toolResult: { details: { delegations: [{ delegationId: "d1", status: "completed", startedAt: 1000, completedAt: 11000 }] } } };
    for (const now of [78000, 98000]) {
      const html = render([task, wait] as typeof task[], true, now);
      expect(html).toContain("子智能体已完成");
      expect(html).toContain("10s");
      expect(html).not.toContain("子智能体正在工作");
    }
  });
  it("restores failed, stopped and interrupted histories without a running card", () => {
    const failed = { ...task, toolResult: { details: { ...task.toolResult.details, status: "failed", completedAt: 3000, error: { code: "FAILED", message: "failure detail" } } } };
    expect(render([failed] as typeof task[], false)).toContain("执行遇到问题");
    const stop = { ...task, id: "stop", toolName: "TaskStop", toolResult: { details: { stopped: [{ delegationId: "d1", status: "running" }] } } };
    expect(render([task, stop] as typeof task[])).toContain("已停止");
    const aborted = { ...task, toolResult: { details: { ...task.toolResult.details, status: "aborted", completedAt: 3000 } } };
    expect(render([aborted] as typeof task[], false)).toContain("已中断");
    const background = render([task], false);
    expect(background).toContain("运行中");
    expect(background).not.toContain("已中断");
  });
  it("keeps delegate rows out of the parent parts and separates workspace tools", () => {
    const child = { id: "child", role: "assistant", text: "child-only answer", parentToolCallId: "call" };
    const read = { id: "read", role: "tool", toolName: "Read" };
    const parts = projectMobileActivityParts([task, child, read], true);
    expect(parts).toHaveLength(2);
    expect(parts.flatMap(part => part.kind === "activity" ? part.items.map(item => item.message.id) : [part.message.id])).toEqual(["task", "read"]);
  });
  it("does not start a new parent turn for the subagent request", () => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
    const source = html.slice(html.indexOf("function groupTranscriptTurns("), html.indexOf("function turnProcessMetrics("));
    const group = new Function("AsterDeskSidebar", "historyTurns", source + ";return groupTranscriptTurns;")({ groupHistoryTurns }, new Map());
    const request = { id: "parent", role: "user", text: "request" };
    const child = { id: "child", role: "user", text: "delegate request", parentToolCallId: "call" };
    const groups = group([request, task, child]);
    expect(groups).toHaveLength(1);
    expect(groups[0].request.id).toBe("parent");
    expect(groups[0].responses.map((message: { id: string }) => message.id)).toEqual(["task", "child"]);
  });
});
  it.each(["lan", "relay"] as const)("keeps fixer reports out of the parent transcript during compaction (%s)", (mode) => {
    const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }).match(/<script>([\s\S]*)<\/script>/)![1];
    const part = (start: string, end: string) => script.slice(script.indexOf(start), script.indexOf(end, script.indexOf(start)));
    const api = new Function("isUserQueuedPrompt", "sessionMessageDisplayText", "applyMessageUpdate", "AsterDeskSidebar", `
      const transcript=new Map(),historyTurns=new Map();let hasMoreHistory=false,turnState={active:true,visibleEndedAt:0};
      const text=value=>value==null?'':String(value);
      ${part('function messageText(', 'function formatElapsed(')}
      ${part('function groupTranscriptTurns(', 'function turnProcessMetrics(')}
      ${part('function applyMessageEvent(', 'function applyProviderReconnect(')}
      return {normalizeItem,groupAssistantTurns:groupTranscriptTurns,applyMessageEvent,transcript};
    `)(isUserQueuedPrompt, sessionMessageDisplayText, applyMessageUpdate, { groupHistoryTurns });
    const report = "<summary>Replaced the whole-history read/rewrite in sessions::delete_message</summary><changes>backend changes</changes>";
    const request = { id: "request", role: "user", text: "修复删除" };
    const parent = { id: "parent", role: "assistant", text: "正在检查压缩边界" };
    const child = api.normalizeItem({ id: "child", itemType: "message", status: "streaming", parentToolCallId: "call", agentName: "fixer", turnId: "turn", content: { id: "child", role: "assistant", content: report } });
    expect(child).toMatchObject({ parentToolCallId: "call", agentName: "fixer", turnId: "turn" });
    const compacting = api.normalizeItem({ id: "compact", itemType: "compaction", status: "streaming", content: { type: "compaction_start" } });
    expect(compacting).toMatchObject({ role: "compaction", text: "正在压缩上下文…" });
    const groups = api.groupAssistantTurns([request, task, parent, child, compacting]);
    expect(projectMobileActivityParts(groups[0].responses, true).filter((part) => part.kind === "message").map((part) => part.message.text)).toEqual([parent.text, compacting.text]);
    const activity = projectMobileActivityParts([task, child], true);
    expect(activity).toEqual([{ kind: "activity", items: [{ kind: "tool", message: task }] }]);
    api.applyMessageEvent({ type: "message_start", message: { id: "live-child", role: "assistant", content: report } }, "streaming", { parentToolCallId: "call", agentName: "fixer", turnId: "turn" });
    expect(api.transcript.get("live-child")).toMatchObject({ parentToolCallId: "call", text: report });
    expect(projectMobileActivityParts(api.groupAssistantTurns([request, task, parent, api.transcript.get("live-child"), compacting])[0].responses, true).filter((part) => part.kind === "message").some((part) => part.message.text?.includes("<summary>"))).toBe(false);
    expect(api.groupAssistantTurns([request, { ...parent, text: "正常回复中的 <summary> 示例" }])[0].responses[0].text).toContain("<summary>");
  });
