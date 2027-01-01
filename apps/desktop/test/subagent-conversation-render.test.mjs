import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

test("delegate conversation renders ordinary bubbles, Markdown, folded tools and shared thinking settings", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { SubagentTranscript } = await server.ssrLoadModule("/src/features/chat/transcript/SubagentTranscript.tsx");
    const { ToolRow, SubagentRunRows } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { TurnProcessDisclosureContext } = await server.ssrLoadModule("/src/lib/turn-process-context.ts");
    const { subagentTranscriptEntries } = await server.ssrLoadModule("/src/lib/subagent-transcript.ts");
    const { default: catalog } = await server.ssrLoadModule("../../packages/i18n/src/locales/zh-CN/index.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalog } } });
    const settings = useAppStore.getState().settings;
    // Zustand's SSR selector uses the initial snapshot; override only in this
    // isolated renderer, so the fixture exercises both real setting branches.
    const initial = useAppStore.getInitialState();
    const message = (id, role, content, extra = {}) => ({ id, role, content,
      createdAt: "2026-11-13T06:00:00Z", status: "complete", ...extra });
    const brief = message("task", "tool", "", { toolCallId: "call", toolArgs: { task: "First brief" } });
    const thought = message("thought", "assistant", "", { thinking: "**Check** the file", parentToolCallId: "call" });
    const read = message("read", "tool", "", { toolName: "Read", toolStatus: "success", toolArgs: { path: "one.ts" }, parentToolCallId: "call" });
    const bash = message("bash", "tool", "", { toolName: "Bash", toolStatus: "success", toolArgs: { command: "test" }, parentToolCallId: "call" });
    const answer = message("answer", "assistant", "**Verified** result", { parentToolCallId: "call" });
    const run = { tasks: [brief], items: [
      { kind: "thinking", message: thought }, { kind: "tool", message: read },
      { kind: "tool", message: bash }, { kind: "answer", message: answer },
    ] };
    const render = (run, isActive = false, expanded = false) => {
      const choices = new Map(subagentTranscriptEntries(run)
        .filter(entry => entry.kind === "assistant-turn")
        .map(entry => [`subagent:${entry.id}`, { open: expanded }]));
      return renderToStaticMarkup(createElement(I18nextProvider, { i18n },
        createElement(TurnProcessDisclosureContext.Provider, { value: choices },
          createElement(SubagentTranscript, { run, isActive }))));
    };
    initial.settings = { ...settings, showThinking: false };
    const withDetails = details => ({ ...run, tasks: [{ ...brief, toolResult: { details } }] });
    const mark = { id: "compact-child", throughMessageId: "call:tool:read", generation: 1, summarized: true, summaryTokens: 9 };
    const compacting = render(withDetails({ delegateCompactions: [{ ...mark, phase: "running", attempt: 1 }] }), true);
    assert.ok(compacting.includes(i18n.t("chat.compactionRowRunning")));
    const waiting = render(withDetails({ delegateCompactions: [{ ...mark, phase: "prepared", attempt: 1 }] }), true);
    assert.ok(waiting.includes(i18n.t("chat.compactionRowPrepared")));
    assert.doesNotMatch(waiting, /compaction-running-label/);
    const saved = render(withDetails({ delegateContext: { version: 1, checkpoint: {
      id: mark.id, throughMessageId: mark.throughMessageId, summary: "child summary", details: { generation: 1 },
    } } }), false, true);
    assert.equal(saved.match(/data-compaction-id="compact-child"/g)?.length, 1);
    assert.ok(saved.includes(i18n.t("chat.compactionRow", { times: 1 })));
    const cardMessage = { ...brief, toolName: "Task", toolStatus: "success",
      toolResult: { details: { delegationId: "delegate", status: "completed" } } };
    const renderCard = (run, isActive = false) => renderToStaticMarkup(createElement(I18nextProvider, { i18n },
      createElement(ToolRow, { message: cardMessage, delegate: run, variant: "topology",
        delegationStatuses: new Map([["delegate", isActive ? "running" : "completed"]]) })));
    const renderInline = (run, isActive = false) => renderToStaticMarkup(createElement(I18nextProvider, { i18n },
      createElement(SubagentRunRows, { run, isActive, agentName: "explorer" })));
    const cardCount = (run, isActive = false) => renderCard(run, isActive)
      .match(/class="subagent-topology-node-steps">([^<]+)/)?.[1];
    const assertCounts = (run, expected, isActive = false) => {
      assert.equal(cardCount(run, isActive), expected ? expected + " 个步骤" : undefined);
      const inline = renderInline(run, isActive);
      assert.match(inline, new RegExp('class="subagent-run-count">' + expected + " 个步骤"));
      const detailCounts = [...render(run, isActive).matchAll(/class="chat-process-steps">(\d+) 个步骤/g)];
      assert.equal(detailCounts.reduce((sum, match) => sum + Number(match[1]), 0), expected);
    };
    assertCounts(run, 2);
    const html = render(run);
    assert.match(html, /class="message-row user"/);
    assert.ok(html.indexOf("First brief") < html.indexOf("Verified"));
    assert.match(html, /<strong[^>]*>Verified<\/strong>/);
    assert.match(html, /turn-process-label/);
    assert.match(html, /用时0秒/);
    assert.match(html, /2 个步骤/);
    assert.doesNotMatch(html, /tool-activity-group/);
    assert.match(render(run, false, true), /tool-activity-group/);
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(html, /Check|thinking-row|subagent-answer/);
    assert.equal((html.match(/<strong[^>]*>Verified<\/strong>/g) ?? []).length, 1);
    const continued = render({ tasks: [brief, { ...brief, id: "next", toolCallId: "next",
      toolArgs: { task: "Second brief" } }], items: [...run.items,
      { kind: "answer", message: { ...answer, id: "next-answer", parentToolCallId: "next", content: "Second answer" } },
    ] });
    assert.equal((continued.match(/class="message-row user"/g) ?? []).length, 2);
    const positions = ["First brief", "Verified", "Second brief", "Second answer"].map(text => continued.indexOf(text));
    assert.ok(positions.every((position, index) => position >= 0 && (!index || position > positions[index - 1])));

    const duplicateAnswer = { ...answer, thinking: "Final reasoning" };
    const duplicateRun = { tasks: [brief], items: [
      { kind: "tool", message: read }, { kind: "thinking", message: duplicateAnswer },
      { kind: "answer", message: duplicateAnswer },
    ] };
    assertCounts(duplicateRun, 1);
    assertCounts({ tasks: [brief], items: [{ kind: "answer", message: answer }] }, 0);
    const progress = { ...answer, id: "progress", content: "Checking the files" };
    const progressRun = { tasks: [brief], items: [
      { kind: "answer", message: progress }, { kind: "tool", message: read },
    ] };
    assertCounts(progressRun, 2, true);
    const withConclusion = { ...progressRun, items: [...progressRun.items, { kind: "answer", message: answer }] };
    assertCounts(withConclusion, 2, true);
    assertCounts(withConclusion, 2);
    const nextTask = { ...brief, id: "resume", toolCallId: "resume", toolArgs: { task: "Continue" } };
    const resumedRun = { tasks: [brief, nextTask], items: [...run.items,
      { kind: "tool", message: { ...read, id: "resumed-read", parentToolCallId: "resume" } },
      { kind: "answer", message: { ...answer, id: "resumed-answer", parentToolCallId: "resume" } },
    ] };
    assertCounts(resumedRun, 3);
    const thoughtRun = { tasks: [brief], items: [{ kind: "thinking", message: thought }] };
    assert.doesNotMatch(render(thoughtRun), /Check/);
    const live = { ...thoughtRun, items: [{ kind: "thinking", message: { ...thought, status: "streaming" } }] };
    assert.match(render(live, true), /tool-activity-thinking-inline/);
    assert.match(render(live, true), /Check/);
    initial.settings = { ...settings, showThinking: true };
    assertCounts(run, 3);
    assertCounts(duplicateRun, 2);
    assertCounts(resumedRun, 4);
    assert.match(render(thoughtRun, false, true), /tool-row thinking/);
    assert.match(render(thoughtRun, false, true), /aria-expanded="true"/);
    assert.match(render(live, true), /thinking-prose/);
    // Switching back hides history without deleting the stored reasoning.
    initial.settings = { ...settings, showThinking: false };
    assert.doesNotMatch(render(thoughtRun), /Check/);
    assert.equal(thought.thinking, "**Check** the file");
  } finally {
    await server.close();
  }
});
