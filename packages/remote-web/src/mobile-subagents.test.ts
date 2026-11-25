import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MobileSubagents } from "../browser/subagents.js";
import { projectMobileActivityParts } from "../browser/activity-parts.js";
import { mobileClientHtml } from "./mobile-client.js";

const task = { id: "task", role: "tool", toolCallId: "call", toolName: "functions.Task", toolStatus: "success", createdAt: new Date(1000).toISOString(), toolArgs: { agent: "explorer", description: "Check mobile UI", task: "Investigate" }, toolResult: { details: { delegationId: "d1", agent: "explorer", status: "running", startedAt: 1000 } } };
function render(messages = [task], active = true, now = 78000) {
  return renderToStaticMarkup(createElement(MobileSubagents, {
    tasks: [task], messages, active, expand: true,
    clock: { now: () => now, subscribe: () => () => {} },
    modelLabel: () => "", renderMessages: () => null,
  }));
}
describe("mobile subagent presentation", () => {
  it("keeps a launched background Task live after the parent tool returns", () => {
    const html = render();
    expect(html).toContain("子智能体正在工作");
    expect(html).toContain("1m 17s");
    expect(html).toContain("subagent-topology-node");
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
    expect(render([task], false)).toContain("已中断");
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
    const group = new Function(source + ";return groupTranscriptTurns;")();
    const request = { id: "parent", role: "user", text: "request" };
    const child = { id: "child", role: "user", text: "delegate request", parentToolCallId: "call" };
    const groups = group([request, task, child]);
    expect(groups).toHaveLength(1);
    expect(groups[0].request.id).toBe("parent");
    expect(groups[0].responses.map((message: { id: string }) => message.id)).toEqual(["task", "child"]);
  });
});
