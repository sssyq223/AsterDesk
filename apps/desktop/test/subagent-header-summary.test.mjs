import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

test("subagent headers state the outcome once, with one settled fraction and elapsed time", async (context) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ActivityGroup, RunActivityIndicator, activityItemDetail } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { SubagentDetail } = await server.ssrLoadModule("/src/features/chat/transcript/SubagentDetail.tsx");
    const { default: catalog } = await server.ssrLoadModule("../../packages/i18n/src/locales/zh-CN/index.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalog } } });
    const now = Date.now();
    context.mock.method(Date, "now", () => now);
    const runningStartedAt = now - 323000;
    for (const [statuses, label] of [
      [["completed"], "子智能体已完成"],
      [["completed", "completed"], "子智能体已完成"],
      [["completed", "failed"], "子智能体已结束，但存在问题"],
      [["stopped"], "子智能体已结束，但存在警告"],
      [["running"], "子智能体正在工作"],
      [["completed", "running"], "子智能体正在工作"],
    ]) {
      const items = statuses.map((status, index) => ({ kind: "tool", message: {
        id: `task-${index}`, role: "tool", content: "", toolName: "Task",
        toolStatus: "success", toolCallId: `task-${index}`,
        createdAt: "2026-11-12T00:00:00.000Z", toolDurationMs: 323000,
        toolArgs: { agent: "explorer", description: "Inspect a file" },
        toolResult: { details: { delegationId: `task-${index}`, status,
          ...(statuses.includes("running") ? { startedAt: runningStartedAt } : {}),
        } },
      } }));
      // A delegate that still says `running` only stays live while its turn
      // does: Stop ends the turn and takes its delegates with it, so the
      // running rows need a live turn to be live at all.
      const items_ = items;
      const isActive = statuses.includes("running");
      const html = renderToStaticMarkup(createElement(I18nextProvider, { i18n },
        createElement(ActivityGroup, { items: items_, isActive })));
      const header = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
      assert.ok(header, "the collapsed disclosure has a header");
      const text = header.replace(/<[^>]*>/g, "");
      assert.ok(text.includes(label), text);
      assert.equal((text.match(/子智能体/g) ?? []).length, 1, text);
      assert.doesNotMatch(text, /Subagent|个子智能体/);
      if (!statuses.includes("running")) {
        assert.ok(text.includes(`·${statuses.length}/${statuses.length}·5m 23s`), text);
        assert.equal((text.match(/已完成|已结束/g) ?? []).length, 1, text);
      } else {
        assert.doesNotMatch(text, /已完成|已结束/);
        assert.ok(text.includes("子智能体正在工作·5m 23s"), text);
        assert.doesNotMatch(text, /\d+\/\d+/, "live header does not imply settlement");
      }
    }
    const render = (component, props) => renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(component, props)));
    for (const [handle, name] of [
      ["fixer", "修复者"], ["explorer", "探索者"],
      ["code-reviewer", "代码审查员"], ["test-runner", "测试执行者"],
      ["ui-designer", "UI 设计师"], ["my-fixer", "my-fixer"],
    ]) {
      const message = { id: "task-name", role: "tool", content: "", toolName: "Task",
        toolStatus: "running", createdAt: "2026-11-12T00:00:00.000Z",
        toolArgs: { agent: handle } };
      assert.equal(activityItemDetail({ kind: "tool", message }, i18n.t.bind(i18n)), name);
      for (const variant of ["default", "topology"]) {
        const html = render(ToolRow, { message, variant });
        assert.ok(html.includes(name), `${handle}: ${variant}`);
        assert.ok(!html.includes(`>${handle}</` ) || handle === name, html);
      }
      assert.ok(render(SubagentDetail, { message }).includes(name), `detail: ${handle}`);
      // One delegate is not a row shape of its own: the count phrase still leads
      // and the name is its own entry, so a turn that fans out and collapses back
      // to one delegate does not deform the live row.
      const oneAgent = render(RunActivityIndicator, { activity: {
        phase: "waiting-subagents", since: Date.now(), subagentCount: 1,
        agents: [{ name: handle, lastPhase: "waiting-model" }],
      } });
      assert.ok(oneAgent.includes("正在等待 1 个子智能体"), oneAgent);
      assert.ok(oneAgent.includes('class="subagent-status-name"'), oneAgent);
      assert.ok(oneAgent.includes(name), oneAgent);
      // Descriptions are prose even when identical to a builtin handle.
      assert.equal(activityItemDetail({ kind: "tool", message: {
        ...message, toolArgs: { agent: handle, description: "fixer" },
      } }, i18n.t.bind(i18n)), "fixer");
      assert.equal(message.toolArgs.agent, handle, "presentation never rewrites stored handles");
    }
    const roster = { id: "wait", role: "tool", content: "", toolName: "TaskWait", toolStatus: "success",
      createdAt: "2026-11-12T00:00:00.000Z", toolResult: { details: { delegations: [
        { delegationId: "one", agent: "fixer", status: "completed" },
        { delegationId: "two", agent: "fixer", status: "completed" },
      ] } } };
    // TaskWait is an actual wait record; TaskList is an explicit snapshot.
    const renderLifecycle = (message, isActive = false) => render(ActivityGroup, {
      items: [{ kind: "tool", message }], isActive,
      runtimeActivity: { phase: "waiting-subagents", since: now, subagentCount: 2 },
    });
    for (const isActive of [false, true]) {
      const waitHeader = renderLifecycle(roster, isActive).match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
      assert.ok(waitHeader.includes("已查询子智能体状态"), waitHeader);
      assert.doesNotMatch(waitHeader, /已查询子智能体进度|委派/);
      const staleStreaming = renderLifecycle({ ...roster, status: "streaming" }, isActive);
      assert.ok(staleStreaming.includes("已查询子智能体状态"), staleStreaming);
      const listHeader = renderLifecycle({ ...roster, toolName: "TaskList" }, isActive);
      assert.ok(listHeader.includes("已查询子智能体进度"), listHeader);
      assert.doesNotMatch(listHeader, /已查看子智能体|委派/);
      const stopHeader = renderLifecycle({ ...roster, toolName: "TaskStop" }, isActive);
      assert.ok(stopHeader.includes("已停止子智能体"), stopHeader);
    }
    const pendingWait = { ...roster, toolStatus: "running", status: "streaming" };
    // Stopping a turn aborts the wait that held it open. The runtime reports
    // that as an interrupted result, which is not an answer to a status
    // question: it belongs with the pending waits, not in the row list.
    const interruptedWait = { ...roster, toolResult: { details: {
      status: "interrupted",
      delegations: [{ delegationId: "one", agent: "fixer", status: "aborted" }],
    } } };
    for (const isActive of [false, true]) {
      const dropped = renderLifecycle(interruptedWait, isActive);
      assert.equal(dropped, "", "an interrupted TaskWait leaves no activity row");
      assert.doesNotMatch(dropped, /已查询子智能体状态/);
    }
    assert.equal(renderLifecycle(pendingWait, true), "", "pending TaskWait has no duplicate gray activity row");
    const oneAgentQuery = { ...roster, toolName: "TaskList", toolResult: { details: { delegations: [
      { delegationId: "one", agent: "fixer", status: "completed" },
    ] } } };
    const queryRow = render(ToolRow, { message: oneAgentQuery }).replace(/<[^>]*>/g, "").replace(/&middot;|&#xB7;/g, "·").replace(/&nbsp;/g, " ");
    assert.ok(queryRow.includes("已查询进度 · 1 个子智能体：修复者"), queryRow);
    assert.doesNotMatch(queryRow, /已查看子智能体|1 个子智能体.*1 个子智能体/);
    assert.equal(activityItemDetail({ kind: "tool", message: oneAgentQuery }, i18n.t.bind(i18n)), "修复者");
    for (const status of ["completed", "running"]) {
      const wait = { ...roster, toolResult: { details: { delegations: [
        { delegationId: "one", agent: "fixer", status },
      ] } } };
      const html = render(ToolRow, { message: wait });
      assert.ok(html.includes("已查询子智能体状态"));
      assert.ok(html.includes("1 个子智能体"));
      assert.ok(html.includes("修复者"));
      assert.doesNotMatch(html, /Subagent|>fixer</);
      assert.doesNotMatch(html, /本次等待结束/);
      if (status === "running") assert.doesNotMatch(html, /已完成/);
    }
    // A `Task` call the runtime rejected never spawned a delegate, so it is its
    // own failed tool row: no subagent card is drawn for it, and the collapsed
    // row names the failure instead of a delegation that never happened.
    const rejected = {
      id: "rejected", role: "tool", content: "", status: "error",
      toolName: "Task", toolStatus: "error",
      createdAt: "2026-11-12T00:00:00.000Z",
      toolArgs: { resume: "abc", task: "continue" },
      toolResult: { content: [{ type: "text", text: 'Validation failed for tool "Task": - agent' }], details: {} },
    };
    const rejectedHeader = render(ActivityGroup, {
      items: [{ kind: "tool", message: rejected }], isActive: false,
    }).match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    assert.ok(rejectedHeader.includes("子智能体调用失败"), rejectedHeader);
    assert.doesNotMatch(rejectedHeader, /已完成|个委派任务/);
    assert.ok(render(RunActivityIndicator, { activity: {
      phase: "waiting-subagents", since: Date.now(), subagentCount: 2,
    } }).includes("正在等待 2 个子智能体"));
  } finally {
    await server.close();
  }
});
