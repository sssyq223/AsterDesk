import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import ts from "typescript";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const start = Date.parse("2026-09-17T00:00:00.000Z");
const row = (id, role, content, extra = {}) => ({ id, role, content, createdAt: new Date(start).toISOString(), ...extra });

test("steering stays below current answer and above the next answer in actual transcript rendering", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    const guidanceRows = [row("gu", "user", "request"),
      row("ga", "assistant", "CURRENT_ANSWER", { status: "streaming" }),
      row("gs", "user", "LATEST_GUIDANCE", { steering: true })];
    const renderGuidance = (rows, active) => renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(AssistantTurn, { entry: buildTranscriptEntries(rows).entries[1], isActive: active })));
    // The stream can have a local assistant row before the provider sends a token.
    const waiting = [guidanceRows[0], row("connecting", "assistant", "", { status: "streaming" }),
      row("before-headers", "user", "GUIDANCE_WHILE_CONNECTING", { steering: true })];
    const waitingHtml = renderGuidance(waiting, true);
    assert.equal(waitingHtml.split("GUIDANCE_WHILE_CONNECTING").length - 1, 1);
    assert.doesNotMatch(waitingHtml, /tool-activity-caret/);
    const assertOrder = (html, ...tokens) => {
      let last = -1;
      for (const token of tokens) {
        const index = html.indexOf(token);
        assert.ok(index > last, `${token} must exist after the previous row`);
        last = index;
      }
      assert.equal(html.split("LATEST_GUIDANCE").length - 1, 1);
    };
    const beforeFirstFrame = [guidanceRows[0], guidanceRows[2], row("second", "user", "SECOND_GUIDANCE", { steering: true })];
    const pending = renderGuidance(beforeFirstFrame, true);
    assertOrder(pending, "turn-process-label", "LATEST_GUIDANCE", "SECOND_GUIDANCE");
    assertOrder(renderGuidance([...beforeFirstFrame, guidanceRows[1]], true),
      "turn-process-label", "LATEST_GUIDANCE", "SECOND_GUIDANCE", "CURRENT_ANSWER");
    for (const active of [true, false]) {
      assertOrder(renderGuidance(guidanceRows, active), "CURRENT_ANSWER", "LATEST_GUIDANCE");
      assertOrder(renderGuidance([guidanceRows[0],
        { ...guidanceRows[1], content: "CURRENT_ANSWER_MORE_DELTAS" }, guidanceRows[2]], active),
        "CURRENT_ANSWER_MORE_DELTAS", "LATEST_GUIDANCE");
    }
    assertOrder(renderGuidance([...guidanceRows,
      row("gn", "assistant", "NEW_ANSWER_AFTER_GUIDANCE", { status: "streaming" })], true),
      "CURRENT_ANSWER", "LATEST_GUIDANCE", "NEW_ANSWER_AFTER_GUIDANCE");
  } finally { await server.close(); }
});

test("whole-turn SSR: live header, final collapse, search expansion, steering and truthful history", async (t) => {
  // Transform-only middleware; no listening server or desktop application.
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn, TranscriptEntryView } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { TurnProcessLabel } = await server.ssrLoadModule("/src/features/chat/transcript/TurnProcess.tsx");
    const { TurnProcessTimingContext, TurnProcessDisclosureContext } = await server.ssrLoadModule("/src/lib/turn-process-context.ts");
    const { TranscriptSearchContext } = await server.ssrLoadModule("/src/lib/transcript-search-context.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    const { AssistantPresentationContext } = await server.ssrLoadModule("/src/lib/assistant-presentation.ts");
    const { MessageRow } = await server.ssrLoadModule("/src/features/chat/transcript/MessageRow.tsx");
    const { compactionProgressMark, contextCompactionMark } = await server.ssrLoadModule("@asterdesk/shared");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    // Keep Vite module loading on real time; freeze only rendered timing.
    t.mock.timers.enable({ apis: ["Date"], now: start + 84000 });
    const plainMessages = [row("plain-u", "user", "hello"), row("plain-a", "assistant", "PLAIN_REPLY", { modelId: "MODEL_MUST_NOT_SHOW", status: "complete" })];
    const plainEntry = buildTranscriptEntries(plainMessages).entries.find(item => item.kind === "assistant-turn");
    const renderPlain = (entry, active=false) => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantPresentationContext.Provider, { value:true }, h(AssistantTurn, {entry,isActive:active,runtimePhase:"正在处理…",runtimeLastActivityAt:0,isSessionRunning:active,runActiveTurnId:active?"turn":null}))));
    const plainHtml=renderPlain(plainEntry);
    assert.match(plainHtml,/assistant-chat-bubble/);
    assert.match(plainHtml,/PLAIN_REPLY/);
    assert.doesNotMatch(plainHtml,/message-action-timestamp/);
    assert.match(plainHtml,/assistant-chat-bubble" title="[^"]*\d{2}:\d{2}:\d{2}/);
    assert.match(plainHtml,/class="assistant-reaction-btn"/);
    assert.doesNotMatch(plainHtml,/assistant-execution-details/);
    const userHtml = renderToStaticMarkup(h(I18nextProvider, {i18n}, h(AssistantPresentationContext.Provider, {value:true}, h(MessageRow, {message:plainMessages[0],isRunning:false}))));
    assert.doesNotMatch(userHtml,/message-action-timestamp/);
    assert.match(userHtml,/title="[^"]*\d{2}:\d{2}:\d{2}/);
    const workerHtml = renderToStaticMarkup(h(I18nextProvider, {i18n}, h(AssistantPresentationContext.Provider, {value:false}, h(MessageRow, {message:plainMessages[0],isRunning:false}))));
    assert.match(workerHtml,/message-action-timestamp/);
    assert.doesNotMatch(userHtml,/<button/);
    assert.doesNotMatch(plainHtml,/assistant-execution-details|MODEL_MUST_NOT_SHOW|turn-process-label|message-meta-model|查看执行详情/);
    const pendingEntry={...plainEntry,parts:[],messages:[]};
    const pendingHtml=renderPlain(pendingEntry,true);
    assert.doesNotMatch(pendingHtml,/assistant-chat-typing|assistant-execution-status/);
    assert.doesNotMatch(pendingHtml,/正在处理|查看执行详情/);
    const failedMessage=row("plain-error","tool","VISIBLE_FAILURE",{toolName:"Read",toolStatus:"error",status:"complete"});
    const errorEntry={...plainEntry,parts:[...plainEntry.parts,{kind:"activity",key:"failure",items:[{kind:"tool",message:failedMessage}]}]};
    assert.match(renderPlain(errorEntry),/assistant-chat-error/); assert.doesNotMatch(renderPlain(errorEntry),/VISIBLE_FAILURE/);
    assert.doesNotMatch(renderPlain(errorEntry), /tool-activity-group|assistant-execution-details/);
    if (process.env.ASTERDESK_REPLY_CAPTURE) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(process.env.ASTERDESK_REPLY_CAPTURE, plainHtml);
    }
    const sidebarSource = await read("../src/components/Sidebar.tsx");
    const assistantButton = sidebarSource.match(/<button[^>]*data-nav="assistant"[\s\S]*?<\/button>/)?.[0];
    assert.ok(assistantButton);
    assert.match(assistantButton, /t\("nav\.personalAssistant"\)/);
    assert.match(assistantButton, /aria-busy={assistantOpening}/);
    assert.doesNotMatch(assistantButton, /正在打开| disabled={assistantOpening}/);
    assert.match(sidebarSource, /if \(assistantOpeningRef.current\) return/);

    const messages = [row("u", "user", "request"),
      row("a", "assistant", "INTERMEDIATE", { thinking: "REASONING", status: "complete" }),
      row("s", "user", "STEERING", { steering: true }),
      row("tool", "tool", "TOOL RESULT", { toolName: "Read", toolStatus: "success" }),
      row("final", "assistant", "FINAL CONCLUSION", { status: "complete" })];
    const entry = buildTranscriptEntries(messages).entries[1];
    const render = (active, search = null, recorded = true) => renderToStaticMarkup(
      h(I18nextProvider, { i18n }, h(TurnProcessTimingContext.Provider, {
        value: recorded ? new Map([["u", { turnId: "runtime", startedAt: start, endedAt: start + 128000, status: "completed" }]]) : new Map(),
      }, h(TranscriptSearchContext.Provider, { value: search }, h(AssistantTurn, { entry, isActive: active })))),
    );
    // Only inspect the outer timing header, not nested tool disclosures.
    const processHeader = (html) => html.match(/<section class="turn-process[^>]*><button[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    const live = render(true);
    assert.doesNotMatch(live, /class="tool-activity-count"/);
    // Stopping flips the turn inactive while its intermediate tool groups
    // remain visible. Neither that transition nor reloading history should
    // resurrect per-group counts; the whole-turn count stays authoritative.
    for (const toolCount of [1, 2]) {
      const stoppedMessages = [row("u", "user", "request"),
        row("intro", "assistant", "Partial progress"),
        ...Array.from({ length: toolCount }, (_, i) => row(`stopped-tool-${i}`, "tool", "done", {
          toolName: i ? "Write" : "Bash", toolArgs: i ? { path: "test.txt", content: "ok" } : { command: "echo ok" },
          toolStatus: "done", status: "done",
        })),
        row("partial", "assistant", "Partial answer", { status: "done" })];
      const stoppedEntry = buildTranscriptEntries(stoppedMessages).entries[1];
      for (const recorded of [false, true]) {
        const stopped = renderToStaticMarkup(h(I18nextProvider, { i18n },
          h(TurnProcessTimingContext.Provider, { value: recorded
            ? new Map([["u", { turnId: "stopped", startedAt: start, endedAt: start + 3000, status: "stopped" }]])
            : new Map() }, h(AssistantTurn, { entry: stoppedEntry, isActive: false }))));
        assert.doesNotMatch(stopped, /class="tool-activity-count"/);
        assert.match(stopped, /tool-activity-label/);
        assert.match(processHeader(stopped), /\d+ 个步骤/);
      }
    }
    assert.ok(processHeader(live));
    assert.doesNotMatch(processHeader(live), /tool-activity-caret/);

    // A live compaction row is anchored to an already-rendered message and
    // arrives as a progress mark, not as a message field. The turn keeps
    // streaming after the checkpoint starts, so the row must stay visible while
    // the turn runs even when the duration disclosure is collapsed.
    const compactionMessages = [
      row("compaction-user", "user", "Continue working"),
      row("compaction-step", "assistant", "STEP WHILE CONTEXT FILLS", { status: "complete" }),
      row("compaction-work", "assistant", "Continuing while context compacts", { status: "streaming" }),
    ];
    const compactionTurn = (compactions) => buildTranscriptEntries(compactionMessages, compactions)
      .entries.find((item) => item.kind === "assistant-turn");
    // The chat transcript (not the private-assistant lane) is where the turn
    // process disclosure owns the compaction row.
    const renderCompaction = (entry, active) => renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(AssistantPresentationContext.Provider, { value: false }, h(AssistantTurn, {
        entry, isActive: active, runtimePhase: "正在处理…", runtimeLastActivityAt: 0,
        isSessionRunning: active, runActiveTurnId: active ? "turn" : null,
      }))));
    const progress = (phase, attempt) => ({
      version: 1, id: "compaction-live", throughMessageId: "compaction-step", phase, attempt,
    });
    const completedMark = contextCompactionMark({
      id: "compaction-live", summary: "Summary while work continues",
      throughMessageId: "compaction-step", tokensBefore: 1200,
      details: { presentation: { id: "compaction-live", throughMessageId: "compaction-step" } },
      createdAt: new Date(start).toISOString(),
    });

    const visibleRow = /<div class="turn-process-step">\s*<button[^>]*data-compaction-id="compaction-live"/;
    const foldedRow = /<div class="turn-process-step" hidden="" inert=""><button[^>]*data-compaction-id="compaction-live"/;

    const rowButton = (html) => html.match(/<button[^>]*data-compaction-id="compaction-live"[^>]*>/)?.[0] ?? "";
    const runningEntry = compactionTurn([compactionProgressMark(progress("running", 1))]);
    const runningCompaction = renderCompaction(runningEntry, true);
    assert.match(runningCompaction, visibleRow);
    assert.match(runningCompaction, /正在压缩上下文…/);
    // A running attempt has no summary yet, so its row cannot open a dialog.
    assert.match(rowButton(runningCompaction), /disabled=""/);
    assert.match(runningCompaction, /Continuing while context compacts/);
    assert.ok(runningCompaction.indexOf('data-compaction-id="compaction-live"')
      < runningCompaction.indexOf("Continuing while context compacts"));

    // Settlement must not hide ongoing work. Only real preparation completion
    // switches to an untimed waiting label until the checkpoint is installed.
    const timedMark = compactionProgressMark({ ...progress("running", 1), startedAt: new Date(start).toISOString() });
    assert.match(renderCompaction(compactionTurn([timedMark]), true), /正在压缩上下文 · /);
    const settledTurn = (mark) => buildTranscriptEntries([
      ...compactionMessages.slice(0, -1),
      row("compaction-work", "assistant", "FINAL AFTER PREPARATION", { status: "complete" }),
    ], [mark]).entries.find((item) => item.kind === "assistant-turn");
    const settledPending = renderCompaction(settledTurn(timedMark), false);
    assert.match(settledPending, /FINAL AFTER PREPARATION/);
    assert.match(settledPending, visibleRow);
    assert.match(settledPending, /正在压缩上下文/);
    const prepared = renderCompaction(settledTurn({ ...timedMark, phase: "prepared" }), false);
    assert.match(prepared, visibleRow);
    assert.match(prepared, /摘要已准备好，等待应用/);
    assert.doesNotMatch(prepared, /正在压缩上下文|compaction-running-label/);
    assert.match(rowButton(prepared), /disabled=""/);
    assert.match(renderCompaction(settledTurn(completedMark), false), foldedRow);
    assert.match(renderCompaction(settledTurn({ ...timedMark, phase: "failed" }), false), /压缩失败/);

    const failedCompaction = renderCompaction(
      compactionTurn([compactionProgressMark(progress("failed", 1))]), true);
    assert.match(failedCompaction, visibleRow);
    const retriedCompaction = renderCompaction(
      compactionTurn([compactionProgressMark(progress("running", 2))]), true);
    assert.match(retriedCompaction, visibleRow);
    assert.equal((retriedCompaction.match(/data-compaction-id="compaction-live"/g) ?? []).length, 1);
    assert.match(retriedCompaction, /第 2 次尝试/);

    const completedWhileRunning = renderCompaction(compactionTurn([completedMark]), true);
    assert.equal((completedWhileRunning.match(/data-compaction-id="compaction-live"/g) ?? []).length, 1);
    assert.match(completedWhileRunning, visibleRow);
    assert.doesNotMatch(completedWhileRunning, foldedRow);
    // Installation stays visible until the conversational turn settles.
    assert.doesNotMatch(rowButton(completedWhileRunning), /disabled/);
    assert.match(rowButton(completedWhileRunning), /上下文已自动压缩/);
    assert.ok(completedWhileRunning.indexOf('data-compaction-id="compaction-live"')
      < completedWhileRunning.indexOf("Continuing while context compacts"));

    // This anchor has later assistant text, so it stays inside the settled process.
    const foldedCompaction = renderCompaction(compactionTurn([completedMark]), false);
    assert.match(foldedCompaction, foldedRow);
    assert.doesNotMatch(foldedCompaction, visibleRow);
    assert.match(foldedCompaction, /Continuing while context compacts/);

    // Keep the completed receipt between the two script groups, not at the tail.
    const scriptMessages = [compactionMessages[0],
      row("script-before", "tool", "done", { toolCallId: "call-before", toolName: "Bash", toolArgs: { command: "echo before" }, toolStatus: "success" }),
      row("script-after", "tool", "done", { toolCallId: "call-after", toolName: "Bash", toolArgs: { command: "echo after" }, toolStatus: "success" }),
      compactionMessages.at(-1)];
    const scriptReceipt = contextCompactionMark({
      id: "compaction-live", summary: "Script summary", throughMessageId: "script-after",
      tokensBefore: 1200, createdAt: new Date(start).toISOString(),
      details: { presentation: { id: "compaction-live", throughMessageId: "script-before" } },
    });
    for (const mark of [
      compactionProgressMark({ ...progress("running", 1), throughMessageId: "script-before" }),
      compactionProgressMark({ ...progress("prepared", 1), throughMessageId: "script-before" }),
      scriptReceipt,
    ]) {
      const scriptEntry = buildTranscriptEntries(scriptMessages, [mark]).entries.find(item => item.kind === "assistant-turn");
      assert.deepEqual(scriptEntry.parts.slice(0, 3).map(part => part.kind === "compaction"
        ? part.mark.id : part.items[0].message.id), ["script-before", "compaction-live", "script-after"]);
      const html = renderCompaction(scriptEntry, true);
      assert.match(html, visibleRow);
      assert.equal((html.match(/data-compaction-id="compaction-live"/g) ?? []).length, 1);
    }

    // A background compaction starts before the turn has produced its first
    // frame, so its only durable anchor is the prompt itself. The row must
    // already render inside the turn's process — below the duration header —
    // so completing the checkpoint cannot move it in from above the header.
    const promptAnchorMessages = [compactionMessages[0],
      row("prompt-live-turn", "assistant", "", { status: "streaming" })];
    const promptAnchorMark = (phase) => ({
      version: 1, id: "compaction-prompt", throughMessageId: "compaction-user", phase, attempt: 1,
    });
    const promptAnchorTurn = (marks) => buildTranscriptEntries(promptAnchorMessages, marks)
      .entries.find((item) => item.kind === "assistant-turn");
    const promptSlot = (html) => {
      const rowIndex = html.indexOf('data-compaction-id="compaction-prompt"');
      assert.ok(rowIndex >= 0, "prompt-anchored row must render");
      assert.equal((html.match(/data-compaction-id="compaction-prompt"/g) ?? []).length, 1);
      const sectionIndex = html.indexOf('<section class="turn-process');
      const headerEnd = html.indexOf("</button>", sectionIndex);
      assert.ok(sectionIndex >= 0 && rowIndex > headerEnd,
        "the prompt-anchored row belongs under the duration header, not above it");
      assert.match(html.slice(rowIndex - 200, rowIndex), /class="turn-process-step"/);
      return rowIndex;
    };
    for (const phase of ["running", "failed", "interrupted"]) {
      const live = renderCompaction(promptAnchorTurn([promptAnchorMark(phase)]), true);
      promptSlot(live);
      assert.match(live, /正在压缩上下文…|压缩失败|压缩已中断/);
      // A live mark occupies the same slot the completed checkpoint will use,
      // so the row never jumps into the turn once the checkpoint lands.
      assert.equal(promptAnchorTurn([promptAnchorMark(phase)]).parts[0].kind, "compaction");
    }
    const completedPromptMark = contextCompactionMark({
      id: "compaction-prompt", summary: "Summary of the prompt cycle",
      throughMessageId: "compaction-user", tokensBefore: 1200,
      details: { presentation: { id: "compaction-prompt", throughMessageId: "compaction-user" } },
      createdAt: new Date(start).toISOString(),
    });
    const completedPromptTurn = promptAnchorTurn([completedPromptMark]);
    assert.equal(completedPromptTurn.parts[0].kind, "compaction");
    promptSlot(renderCompaction(completedPromptTurn, true));

    // Completed terminal and user anchors both render in the next request's
    // process, not between its user message and assistant turn.
    const userAnchorMark = contextCompactionMark({
      id: "compaction-user-anchor", summary: "Summary before the response",
      throughMessageId: "next-compaction-user", tokensBefore: 1200,
      details: { presentation: { id: "compaction-user-anchor", throughMessageId: "next-compaction-user" } },
      createdAt: new Date(start).toISOString(),
    });
    const terminalEntries = buildTranscriptEntries([
      compactionMessages[0],
      row("terminal-tool", "tool", "done", { toolName: "Read", toolStatus: "success" }),
      compactionMessages[1],
      row("next-compaction-user", "user", "NEXT REQUEST AFTER COMPACTION"),
      row("next-compaction-answer", "assistant", "NEXT ASSISTANT ANSWER", { status: "complete" }),
    ], [completedMark, userAnchorMark]).entries;
    const terminalHtml = renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(AssistantPresentationContext.Provider, { value: false },
        terminalEntries.map((entry, index) => h(TranscriptEntryView, {
          key: index, entry, isRunning: false, isActive: false,
        })))));
    assert.deepEqual(terminalEntries.map(entry => entry.kind), [
      "message", "assistant-turn", "message", "assistant-turn",
    ]);
    assert.deepEqual(terminalEntries[3].parts.slice(0, 2).map(part =>
      part.kind === "compaction" ? part.mark.id : part.kind), [
      "compaction-live", "compaction-user-anchor",
    ]);
    const processForRows = (id) => {
      const rowIndex = terminalHtml.indexOf(`data-compaction-id="${id}"`);
      assert.ok(rowIndex >= 0, `${id} must render once`);
      const sectionStart = terminalHtml.lastIndexOf('<section class="turn-process', rowIndex);
      const sectionEnd = terminalHtml.indexOf("</section>", rowIndex) + "</section>".length;
      const section = terminalHtml.slice(sectionStart, sectionEnd);
      assert.match(section, /aria-expanded="false"/);
      assert.match(section, new RegExp(`<div class="turn-process-step" hidden="" inert=""><button[^>]*data-compaction-id="${id}"`));
      assert.ok(rowIndex < terminalHtml.indexOf("NEXT ASSISTANT ANSWER"));
      assert.equal((terminalHtml.match(new RegExp(`data-compaction-id="${id}"`, "g")) ?? []).length, 1);
      return rowIndex;
    };
    const terminalRowIndex = processForRows("compaction-live");
    const userRowIndex = processForRows("compaction-user-anchor");
    assert.ok(terminalHtml.indexOf("NEXT REQUEST AFTER COMPACTION") < terminalRowIndex);
    assert.ok(terminalRowIndex < userRowIndex);
    assert.ok(userRowIndex < terminalHtml.indexOf("NEXT ASSISTANT ANSWER"));
    assert.match(terminalHtml, foldedRow);
    assert.doesNotMatch(rowButton(terminalHtml), /disabled/);
    assert.match(rowButton(terminalHtml), /上下文已自动压缩/);
    for (const answerStarted of [false, true]) {
      const streamingMessages = [...messages.slice(0, -1), row("streaming-final", "assistant",
        answerStarted ? "STREAMING CONCLUSION" : "", { status: "streaming" })];
      const streaming = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantTurn, {
        entry: buildTranscriptEntries(streamingMessages).entries[1], isActive: true,
      })));
      assert.ok(processHeader(streaming));
      assert.doesNotMatch(processHeader(streaming), /tool-activity-caret/);
    }
    assert.match(live, /用时1分24秒/);
    assert.match(live, /2 个步骤/);
    assert.doesNotMatch(live, /turn-process-preview/);
    assert.doesNotMatch(live, /<div class="turn-process-step" hidden="" inert=""><div class="message-line assistant-turn-line"[\s\S]*INTERMEDIATE/);
    assert.match(live, /FINAL CONCLUSION/);
    assert.match(live, /aria-expanded="false"/);
    assert.doesNotMatch(live, /working-indicator/);
    const collapsed = render(false);
    assert.match(processHeader(collapsed), /tool-activity-caret/);
    assert.match(collapsed, /用时2分8秒/);
    assert.match(collapsed, /aria-expanded="false"/);
    assert.match(collapsed, /<div[^>]* hidden="" inert="">[\s\S]*data-message-id="a"/);
    assert.match(collapsed, /data-message-id="s"/);
    assert.match(collapsed, /STEERING/);
    assert.doesNotMatch(collapsed, /hidden="" inert=""><[^>]*data-message-id="s"/);
    assert.match(collapsed, /<\/section><div class="message-line assistant-turn-line"><div class="message-bubble assistant-turn-fragment" data-message-id="final"><div class="prose-chat">/);
    assert.match(collapsed, /FINAL CONCLUSION/);
    const compactionEntry = buildTranscriptEntries([
      row("compaction-user", "user", "request"),
      row("compaction-tool", "tool", "result", { toolName: "Read", toolStatus: "success" }),
      row("compaction-thinking", "assistant", "", { thinking: "working", status: "streaming" }),
    ], [{
      id: "checkpoint",
      throughMessageId: "compaction-tool",
      generation: 1,
      summaryTokens: 100,
      summarized: true,
      summary: "summary",
    }]).entries[1];
    const foldedRuntime = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantTurn, {
      entry: compactionEntry,
      isActive: true,
      processPhase: h("span", null, "正在补救空回复…"),
    })));
    assert.doesNotMatch(foldedRuntime, /正在补救空回复/);
    // Compaction keeps its chronological slot inside the turn process. Completed
    // work stays visible while active and folds only after the turn settles.
    const visibleCheckpoint = (html) => {
      const slot = html.match(/<div class="turn-process-step"([^>]*)><button\b([^>]*data-compaction-id="checkpoint"[^>]*)>/);
      assert.ok(slot, "checkpoint must have its own direct process slot");
      assert.doesNotMatch(slot[1], /\bhidden\b|\binert\b/);
      assert.equal((html.match(/data-compaction-id="checkpoint"/g) ?? []).length, 1);
      return slot[2];
    };
    const foldedCheckpointSlot = (html) => {
      const slot = html.match(/<div class="turn-process-step"([^>]*)><button\b[^>]*data-compaction-id="checkpoint"/);
      assert.ok(slot, "checkpoint must keep its own direct process slot");
      assert.match(slot[1], /\bhidden\b/);
    };
    visibleCheckpoint(foldedRuntime);
    const renderCheckpoint = (entry, search = null) => renderToStaticMarkup(
      h(I18nextProvider, { i18n }, h(TranscriptSearchContext.Provider, { value: search },
        h(AssistantTurn, { entry, isActive: false }))));
    const finishedCheckpoint = {
      ...compactionEntry,
      parts: [...compactionEntry.parts, { kind: "message", message:
        row("compaction-final", "assistant", "CHECKPOINT FINAL ANSWER", { status: "complete" }) }],
    };
    const foldedCheckpoint = renderCheckpoint(finishedCheckpoint);
    assert.match(foldedCheckpoint, /aria-expanded="false"/);
    foldedCheckpointSlot(foldedCheckpoint);
    assert.ok(foldedCheckpoint.indexOf('data-compaction-id="checkpoint"') < foldedCheckpoint.indexOf("CHECKPOINT FINAL ANSWER"));
    assert.match(foldedCheckpoint, /<\/section>[\s\S]*CHECKPOINT FINAL ANSWER/);
    const expandedCheckpoint = renderCheckpoint(finishedCheckpoint, {
      messageId: "compaction-tool", requestId: 1, query: "result",
    });
    assert.match(expandedCheckpoint, /aria-expanded="true"/);
    assert.match(expandedCheckpoint, /上下文已自动压缩/);
    assert.doesNotMatch(expandedCheckpoint, /turn-process-step" hidden/);
    assert.equal((expandedCheckpoint.match(/data-compaction-id="checkpoint"/g) ?? []).length, 1);
    visibleCheckpoint(expandedCheckpoint);
    // Retry/failure updates retain the checkpoint id and chronological slot;
    // a summary-less slot cannot open a nonexistent summary dialog.
    for (const [phase, attempt] of [["running", 1], ["prepared", 1], ["failed", 1], ["running", 2], ["interrupted", 2]]) {
      const retryEntry = {
        ...finishedCheckpoint,
        parts: finishedCheckpoint.parts.map(part => part.kind === "compaction"
          ? { ...part, mark: { ...part.mark, phase, attempt, summary: undefined } } : part),
      };
      const html = renderCheckpoint(retryEntry);
      if (phase === "running" || phase === "prepared") {
        assert.match(visibleCheckpoint(html), /disabled=""/);
        const expandedRetry = renderCheckpoint(retryEntry, {
          messageId: "compaction-tool", requestId: 1, query: "result",
        });
        assert.match(visibleCheckpoint(expandedRetry), /disabled=""/);
      } else {
        foldedCheckpointSlot(html);
      }
      assert.equal((html.match(/data-compaction-id="checkpoint"/g) ?? []).length, 1);
      assert.ok(html.indexOf('data-compaction-id="checkpoint"') < html.indexOf("CHECKPOINT FINAL ANSWER"));
      assert.doesNotMatch(html, /class="transcript-compaction-dialog"/);
    }
    const expanded = render(false, { messageId: "a", requestId: 1, query: "REASONING" });
    assert.match(expanded, /aria-expanded="true"/);
    assert.match(processHeader(expanded), /tool-activity-caret/);
    assert.doesNotMatch(expanded, /<div[^>]* hidden="" inert="">/);
    // Off mode is a transient ticker: a settled thought leaves no block, no
    // thinking-prose row and no archived inline note beside the finished calls.
    assert.doesNotMatch(expanded, /thinking-prose/);
    assert.doesNotMatch(expanded, /tool-row thinking/);
    assert.doesNotMatch(expanded, /tool-activity-thinking-inline/);
    assert.doesNotMatch(expanded, /REASONING/);
    assert.doesNotMatch(expanded, /data-message-id="tool"/);
    assert.match(expanded, /<div class="tool-activity-body" id="[^"]+"><\/div>/);
    const toolExpanded = render(false, { messageId: "tool", requestId: 2, query: "TOOL RESULT" });
    assert.match(toolExpanded, /<div class="tool-activity-group\s+open\s*"><button class="tool-activity-header" aria-expanded="true"/);
    assert.match(toolExpanded, /data-message-id="tool"/);
    assert.ok(toolExpanded.indexOf("INTERMEDIATE") < toolExpanded.indexOf('data-message-id="tool"'));
    assert.ok(toolExpanded.indexOf('data-message-id="tool"') < toolExpanded.indexOf("FINAL CONCLUSION"));
    assert.match(expanded, /INTERMEDIATE/);
    const history = render(false, null, false);
    assert.match(history, /2 个步骤/);
    const preToken = renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(TurnProcessLabel, { timing: { startedAt: start }, status: "running" })));
    assert.match(preToken, /用时1分24秒/);
    t.mock.timers.tick(1000);
    const tick = renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(TurnProcessLabel, { timing: { startedAt: start }, status: "running", count: 5 })));
    assert.match(tick, /用时1分25秒/);
    assert.match(tick, /5 个步骤/);
    const settledWithCount = renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(TurnProcessLabel, {
        timing: { startedAt: start, endedAt: start + 128000 }, status: "settled", count: 5,
      })));
    assert.match(settledWithCount, /用时2分8秒[\s\S]*transcript-meta-separator[\s\S]*5 个步骤/);
    for (const [status, label] of [["failed", "执行失败"], ["stopped", "已停止"]]) {
      const html = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(TurnProcessLabel, { timing: {}, status })));
      assert.ok(html.includes(label));
      assert.doesNotMatch(html, /用时|已完成/);
    }
    const failedWithDuration = renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(TurnProcessLabel, {
        timing: { startedAt: start, endedAt: start + 128000 }, status: "failed",
      })));
    assert.match(failedWithDuration, /用时2分8秒/);
    assert.doesNotMatch(failedWithDuration, /执行失败/);
    const abortedWithCount = renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(TurnProcessLabel, {
        timing: { startedAt: start, endedAt: start + 128000 }, status: "aborted", count: 5,
      })));
    assert.match(abortedWithCount, /用时2分8秒[\s\S]*transcript-meta-separator[\s\S]*5 个步骤/);
    assert.doesNotMatch(abortedWithCount, /执行失败|已中止/);
    // Each model/tool batch owns a disclosure; commentary separates batches.
    const batchMessages = [row("batch-user", "user", "request"),
      row("read-a", "tool", "READ A", { toolName: "Read", toolStatus: "success" }),
      row("read-b", "tool", "READ B", { toolName: "Read", toolStatus: "success" }),
      row("progress", "assistant", "STAGE COMMENTARY", { status: "complete" }),
      row("read-c", "tool", "", { toolName: "Read", toolStatus: "running" })];
    const renderBatch = (messages, active) => renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(AssistantTurn, { entry: buildTranscriptEntries(messages).entries[1], isActive: active })));
    const groupStates = (html) => [...html.matchAll(/class="tool-activity-group ([^"]*)"/g)].map((match) => match[1]);
    const twoBatches = renderBatch(batchMessages, true);
    assert.deepEqual(groupStates(twoBatches).map((state) => /\bopen\b/.test(state)), [false, false]);
    assert.deepEqual(groupStates(twoBatches).map((state) => state.trim().split(/\s+/).filter(Boolean)), [[], ["active", "is-tool-running"]]);
    assert.doesNotMatch(twoBatches, /class="tool-activity-preview"/);
    assert.match(twoBatches, /已读取文件/);
    assert.match(twoBatches, /正在阅读文件/);
    assert.equal([...twoBatches.matchAll(/class="tool-activity-icon[^\"]*"[^>]*><svg[^>]*lucide-file-text/g)].length, 2, "settled reads and the live read retain their file icons");
    for (const [toolName, glyph] of [["Write", "lucide-pencil-line"], ["Grep", "lucide-search"], ["Bash", '<rect x="3" y="3.5"']]) {
      const html = renderBatch([row("icon-user", "user", "request"), row("icon-tool", "tool", "", { toolName, toolStatus: "running" })], true);
      const icon = html.match(/class="tool-activity-icon[^\"]*"[^>]*>([\s\S]*?)<\/span>/)?.[1];
      assert.ok(icon?.includes(glyph), toolName + " live summary uses its operation icon");
      assert.ok(!icon?.includes("lucide-wrench"), toolName + " is not a generic tool");
    }
    const liveMixed = renderBatch([row("live-user", "user", "request"),
      row("live-read", "tool", "", { toolName: "Read", toolStatus: "success" }),
      row("live-search", "tool", "", { toolName: "Grep", toolStatus: "running" })], true);
    assert.match(liveMixed, /class="tool-activity-icon mixed"[^>]*><svg[^>]*lucide-search/);
    // A later tool part must not hide the earlier visible activity row while
    // the same turn is still live; doing so shrinks the scroll content and
    // lets the browser clamp the pinned viewport downward.
    assert.doesNotMatch(twoBatches, /hidden="" inert"><div class="tool-activity-group/);
    assert.match(twoBatches, /STAGE COMMENTARY/);
    assert.doesNotMatch(twoBatches, /class="turn-process-activity"/);
    const mixedBatchMessages = [
      row("mixed-user", "user", "request"),
      row("mixed-search", "tool", "SEARCH", { toolName: "Grep", toolStatus: "success" }),
      row("mixed-run", "tool", "RUN", { toolName: "Bash", toolStatus: "success" }),
      row("mixed-edit", "tool", "EDIT", { toolName: "Edit", toolStatus: "success" }),
      row("mixed-final", "assistant", "MIXED CONCLUSION", { status: "complete" }),
    ];
    const mixedBatch = renderBatch(mixedBatchMessages, false);
    assert.doesNotMatch(mixedBatch, /class="tool-activity-icon mixed"/);
    const expandedMixed = renderCheckpoint(buildTranscriptEntries(mixedBatchMessages).entries[1], {
      messageId: "mixed-search", requestId: 2, query: "SEARCH",
    });
    assert.match(expandedMixed, /class="tool-activity-icon mixed"/);
    assert.match(expandedMixed, /class="tool-activity-icon mixed"[^>]*><svg[^>]*lucide-pencil-line/);
    assert.match(expandedMixed, /class="tool-row-icon"[^>]*><svg[^>]*lucide-search/);
    const finishedBatches = renderBatch([...batchMessages.slice(0, -1),
      row("read-c", "tool", "READ C", { toolName: "Read", toolStatus: "success" }),
      row("batch-final", "assistant", "VISIBLE CONCLUSION", { status: "complete" })], false);
    assert.deepEqual(groupStates(finishedBatches), []);
    assert.doesNotMatch(finishedBatches, /class="turn-process open/);
    assert.match(finishedBatches, /<\/section><div class="message-line assistant-turn-line"><div class="message-bubble assistant-turn-fragment" data-message-id="batch-final"><div class="prose-chat"><p[^>]*>VISIBLE CONCLUSION/);

    const interrupted = renderBatch([
      row("interrupted-user", "user", "build"),
      row("interrupted-progress", "assistant", "VISIBLE BEFORE STOP", { status: "complete" }),
      row("interrupted-tool", "tool", "aborted", {
        toolName: "Bash",
        toolStatus: "error",
        isError: true,
        toolResult: { details: { code: "TOOL_ABORTED" }, isError: true },
        status: "complete",
      }),
    ], false);
    assert.match(interrupted, /用时0秒/);
    assert.match(interrupted, /2 个步骤/);
    assert.doesNotMatch(interrupted, /执行失败|已中止/);
    assert.match(interrupted, /VISIBLE BEFORE STOP/);
    assert.doesNotMatch(interrupted, /hidden="" inert=""><[^>]*data-message-id="interrupted-progress"/);

    const stoppedWithoutTerminalMarker = renderBatch([
      row("stopped-user", "user", "inspect"),
      row("stopped-progress", "assistant", "VISIBLE WITHOUT CONCLUSION", {
        status: "complete",
      }),
      row("stopped-tool", "tool", "running", {
        toolName: "Read",
        toolStatus: "running",
        status: "streaming",
      }),
    ], false);
    assert.match(stoppedWithoutTerminalMarker, /已停止/);
    assert.match(stoppedWithoutTerminalMarker, /VISIBLE WITHOUT CONCLUSION/);
    assert.doesNotMatch(stoppedWithoutTerminalMarker, /hidden="" inert=""><[^>]*data-message-id="stopped-progress"/);

    const recovered = renderBatch([
      row("recovered-user", "user", "build"),
      row("recovered-tool", "tool", "aborted", {
        toolName: "Bash",
        toolStatus: "error",
        isError: true,
        toolResult: { details: { code: "TOOL_ABORTED" }, isError: true },
        status: "complete",
      }),
      row("recovered-final", "assistant", "RECOVERED CONCLUSION", { status: "complete" }),
    ], false);
    assert.doesNotMatch(recovered, /执行失败|已中止/);
    assert.match(recovered, /RECOVERED CONCLUSION/);
    assert.match(recovered, /class="turn-process-step" hidden="" inert=""><\/div>/);
    useAppStore.getInitialState().plugins = [{ id: "pi.task-progress", enabled: true, bundled: true, source: "builtin", scope: { mode: "global", projects: [] } }];
    const freshTask = {
      kind: "task_progress", version: 1, taskId: "task-live", title: "Repair feature",
      status: "active", updatedAt: new Date(start).toISOString(),
      steps: ["inspect", "fix", "verify"].map((id, index) => ({
        id, label: id, status: index === 0 ? "in_progress" : "pending",
      })),
    };
    const liveReceipt = (id, snapshot = freshTask, extra = {}) => row(id, "tool", JSON.stringify(snapshot), {
      toolName: "UpdateProgress", toolStatus: "success",
      toolResult: { content: [{ type: "text", text: JSON.stringify(snapshot) }] }, ...extra,
    });
    const progressRows = [row("progress-user", "user", "repair feature")];
    const assertProgressHeader = (completed, total = 3) => {
      const header = processHeader(renderBatch(progressRows, true));
      assert.ok(header.includes("已完成 " + completed + "/" + total + " 个阶段"), header);
      assert.doesNotMatch(header, /已更新任务进度|×\d/);
      assert.equal((header.match(/个阶段/g) ?? []).length, 1);
    };
    progressRows.push(liveReceipt("created"));
    assertProgressHeader(0);
    progressRows.push(liveReceipt("same-progress-again"));
    assertProgressHeader(0);
    const nextTask = { ...freshTask, updatedAt: new Date(start + 1000).toISOString(),
      steps: freshTask.steps.map((step, index) => ({ ...step, status: index === 0 ? "completed" : index === 1 ? "in_progress" : "pending" })),
    };
    progressRows.push(liveReceipt("advanced", nextTask));
    assertProgressHeader(1);
    progressRows.push(liveReceipt("failed-update", freshTask, { toolStatus: "error", isError: true }));
    progressRows.push(liveReceipt("child-update", freshTask, { parentToolCallId: "delegate" }));
    assertProgressHeader(1);
    progressRows.push(liveReceipt("blocked-update", { ...nextTask, status: "blocked", reason: "Needs input",
      steps: nextTask.steps.map(step => step.status === "in_progress" ? { ...step, status: "blocked" } : step),
    }));
    assertProgressHeader(1);
    progressRows.push(liveReceipt("cancelled-update", { ...nextTask, status: "cancelled", reason: "Scope changed" }));
    assertProgressHeader(1);
    const secondTask = { ...freshTask, taskId: "second-task", title: "Second task",
      updatedAt: new Date(start + 2000).toISOString() };
    const oldTask = { ...nextTask, status: "cancelled" };
    for (const active of [true, false]) {
      const multiple = processHeader(renderBatch([row("multi-user", "user", "two tasks"),
        liveReceipt("first-task", oldTask), liveReceipt("second-task", secondTask),
        liveReceipt("second-task-repeat", secondTask, { toolResult: {
          content: [oldTask, secondTask].map(snapshot => ({ type: "text", text: JSON.stringify(snapshot) })),
        } })], active));
      assert.match(multiple, /已完成 0\/3 个阶段/);
      assert.doesNotMatch(multiple, /Repair feature|Second task|已完成 1\/3 个阶段/);
      assert.equal((multiple.match(/个阶段/g) ?? []).length, 1);
    }
    const completedSecondTask = { ...secondTask, status: "completed",
      updatedAt: new Date(start + 3000).toISOString(),
      steps: secondTask.steps.map(step => ({ ...step, status: "completed" })) };
    const completedMultiple = processHeader(renderBatch([row("done-user", "user", "finish second task"),
      liveReceipt("old-cancelled-task", oldTask), liveReceipt("completed-second-task", completedSecondTask)], false));
    assert.match(completedMultiple, /已完成 3\/3 个阶段/);
    assert.doesNotMatch(completedMultiple, /Repair feature|Second task|已完成 1\/3 个阶段/);
    assert.equal((completedMultiple.match(/个阶段/g) ?? []).length, 1);
    for (const taskProgress of [[oldTask, completedSecondTask], [completedSecondTask, oldTask]]) {
      for (const status of ["running", "completed", "stopped", "failed"]) {
        const header = renderToStaticMarkup(h(I18nextProvider, { i18n },
          h(TurnProcessLabel, { timing: {}, status, taskProgress })));
        assert.match(header, /已完成 3\/3 个阶段/);
        assert.doesNotMatch(header, /Repair feature|Second task|已完成 1\/3 个阶段/);
        assert.equal((header.match(/个阶段/g) ?? []).length, 1);
      }
    }
    const { en } = await import("../../../packages/i18n/src/locales/en/index.ts");
    i18n.addResourceBundle("en", "translation", en);
    await i18n.changeLanguage("en");
    const englishHeader = processHeader(renderBatch([row("english-user", "user", "repair"),
      liveReceipt("english-start"), liveReceipt("english-repeat")], true));
    assert.match(englishHeader, /0 of 3 stages completed/);
    assert.doesNotMatch(englishHeader, /In progress|Updated task progress|×\d/);
    await i18n.changeLanguage("zh-CN");
    for (const status of ["completed", "cancelled"]) {
      const taskSnapshot = {
        kind: "task_progress", version: 1, taskId: "task-final", title: "Build feature",
        status, updatedAt: new Date(start + 5000).toISOString(),
        steps: [{ id: "build", label: "Build", status: status === "completed" ? "completed" : "pending" }],
        ...(status === "cancelled" ? { reason: "Scope changed" } : {}),
      };
      const taskReceipt = (id, snapshot = taskSnapshot) => row(id, "tool", JSON.stringify(snapshot), {
        toolName: "UpdateProgress", toolStatus: "success",
        toolResult: { content: [{ type: "text", text: JSON.stringify(snapshot) }] },
      });
      for (const includeRead of [true, false]) {
        const taskEntry = buildTranscriptEntries([
          row("task-user", "user", "build feature"),
          taskReceipt("task-active", { ...taskSnapshot, status: "active", reason: undefined,
            steps: [{ id: "build", label: "Build", status: "in_progress" }] }),
          ...(includeRead ? [row("task-read", "tool", "read source", { toolName: "Read", toolStatus: "success" })] : []),
          row("task-final", "assistant", "PROGRESS_FINAL_ANSWER", { status: "complete" }),
          taskReceipt("task-completed"), taskReceipt("task-completed-again"),
        ]).entries.find(entry => entry.kind === "assistant-turn");
        const renderTask = (open) => renderToStaticMarkup(h(I18nextProvider, { i18n },
          h(TurnProcessDisclosureContext.Provider, { value: new Map([
            [taskEntry.requestId ? `request:${taskEntry.requestId}` : `turn:${taskEntry.id}`, { open }],
          ]) }, h(AssistantTurn, { entry: taskEntry, isActive: false, currentProgressTaskId: taskSnapshot.taskId }))));
        for (const open of [false, true]) {
          const taskHistoryHtml = renderTask(open);
          const processHtml = taskHistoryHtml.match(/<section class="turn-process[\s\S]*?<\/section>/)?.[0];
          assert.ok(processHtml?.includes('class="task-progress-history"'), "terminal progress stays inside the process disclosure");
          assert.match(processHeader(taskHistoryHtml), new RegExp(`aria-expanded="${open}"`));
          const taskHeader = processHeader(taskHistoryHtml);
          assert.ok(taskHeader.includes("已完成 " + (status === "completed" ? 1 : 0) + "/1 个阶段"), taskHeader);
          assert.equal((taskHeader.match(/个阶段/g) ?? []).length, 1);
          assert.doesNotMatch(taskHeader, /进行中|已取消|受阻|已更新任务进度|×\d/);
          const historySlot = processHtml.match(/<div class="turn-process-step"([^>]*)><details[^>]*class="task-progress-history"/);
          assert.ok(historySlot, "task history owns a process slot");
          if (open) assert.doesNotMatch(historySlot[1], /\bhidden\b|\binert\b/);
          else assert.match(historySlot[1], /hidden="" inert=""/);
          assert.equal((taskHistoryHtml.match(/class="task-progress-history"/g) ?? []).length, 1);
          const answerTail = taskHistoryHtml.slice(taskHistoryHtml.indexOf("</section>") + "</section>".length);
          assert.match(answerTail, /PROGRESS_FINAL_ANSWER/);
          assert.doesNotMatch(answerTail, /task-progress-history/);
          if (status === "cancelled") assert.match(processHtml, /Scope changed/);
        }
      }
    }
  } finally {
    t.mock.timers.reset();
    await server.close();
  }
});

test("real disclosure hook keeps manual choices across completion and search reopens it", async () => {
  const source = await read("../src/features/chat/transcript/shared.tsx");
  const hook = source.match(/export function useAutomaticDisclosure\([\s\S]*?return \{ open, toggle, collapse, claim, titleRef \};\r?\n\}/)[0];
  const compiled = ts.transpile(hook.replace("export ", ""));
  const slots = []; let cursor = 0; let effects = [];
  const state = (initial) => {
    const i = cursor++; if (!(i in slots)) slots[i] = initial;
    return [slots[i], (value) => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
  };
  const ref = (initial) => { const i = cursor++; return slots[i] ??= { current: initial }; };
  const effect = (fn, deps) => {
    const i = cursor++; const prior = slots[i];
    if (!prior || deps.some((dep, index) => dep !== prior[index])) effects.push(fn);
    slots[i] = deps;
  };
  const callback = (fn, deps) => {
    const i = cursor++; const prior = slots[i];
    if (!prior || deps.some((dep, index) => dep !== prior.deps[index])) slots[i] = { fn, deps };
    return slots[i].fn;
  };
  const useHook = new Function("useState", "useRef", "useCallback", "useLayoutEffect", "useDisclosureAnchorNotifier",
    compiled + ";return useAutomaticDisclosure;")(state, ref, callback, effect, () => undefined);
  const render = (active, reveal, memory) => {
    cursor = 0; effects = []; useHook(active, reveal, memory); effects.forEach((fn) => fn());
    cursor = 0; effects = []; return useHook(active, reveal, memory);
  };
  assert.equal(render(true).open, true);
  assert.equal(render(false).open, false);
  render(false).toggle(); // the same handler wired to aria-expanded in the UI
  assert.equal(render(false).open, true);
  assert.equal(render(true).open, true);
  assert.equal(render(false).open, true);
  render(false).collapse();
  assert.equal(render(true).open, false);
  assert.equal(render(false, 1).open, true);
  render(false, 1).collapse();
  assert.equal(render(false, 1).open, false);
  assert.equal(render(false, 2).open, true);

  const { turnProcessDisclosureChoice } = await import("../src/lib/turn-process-context.ts");
  const sessionA = new Map();
  const sessionB = new Map();
  const choice = (pane, key = "request:u1") => turnProcessDisclosureChoice(pane, key);
  const remount = (pane, active = false, reveal, key) => {
    slots.length = 0; // destroy all hook state, like Tail -> History reconciliation
    return render(active, reveal, choice(pane, key));
  };
  // A completed tail is opened manually, then removed from Tail and mounted in History.
  assert.equal(remount(sessionA).open, false);
  render(false, undefined, choice(sessionA)).toggle();
  assert.equal(remount(sessionA).open, true);
  assert.equal(remount(sessionA, false, undefined, "request:u2").open, false);
  assert.equal(remount(sessionB).open, false, "same request ID in another session has no saved choice");
  assert.equal(remount(sessionA).open, true, "other pane cannot overwrite the first pane");
  // Persist synchronously: no intervening render/effect before destroying the tail.
  render(false, undefined, choice(sessionA)).collapse();
  assert.equal(remount(sessionA, true).open, false, "manual close also survives remount");
  assert.equal(remount(sessionA, false, 10).open, true, "new search overrides a saved close");
  assert.equal(remount(sessionA).open, true, "search reveal survives clearing the target and remounting");
  render(false, 10, choice(sessionA)).collapse();
  assert.equal(remount(sessionA, false, 10).open, false, "consumed search must not undo a later manual close");
  assert.equal(remount(sessionA, false, 11).open, true, "a new search request still reveals");
  const untouched = "turn:without-request";
  assert.equal(remount(sessionA, true, undefined, untouched).open, true);
  assert.equal(remount(sessionA, false, undefined, untouched).open, false, "automatic live openness is not a saved reader choice");
  remount(sessionA, true, undefined, "request:claimed").claim();
  assert.equal(remount(sessionA, false, undefined, "request:claimed").open, true, "interacting with process details claims the open state");
});

test("only the lightweight header owns its one-second clock; all locales define new copy", async () => {
  const source = await read("../src/features/chat/transcript/TurnProcess.tsx");
  const [label, process] = source.split("export function TurnProcess(");
  assert.match(label, /setInterval\(\(\) => setNow\(Date.now\(\)\), 1000\)/);
  assert.match(label, /clearInterval\(timer\)/);
  assert.doesNotMatch(process, /setInterval|setNow/);
  for (const locale of ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "tr"]) {
    const catalog = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of ["toolBatchRunning", "toolBatchCompleted", "turnRunning", "turnElapsed", "turnProcess", "turnFailed", "turnAborted", "turnStopped", "turnDurationSeconds", "turnDurationMinutes"]) {
      assert.match(catalog, new RegExp(`\\b${key}"?:`), `${locale}: ${key}`);
    }
  }
});

test("disclosure memory is owned above both transcript lanes and reset on session change", async () => {
  const pane = await read("../src/features/chat/transcript/ChatTranscript.tsx");
  const turn = await read("../src/features/chat/transcript/AssistantTurn.tsx");
  const process = await read("../src/features/chat/transcript/TurnProcess.tsx");
  assert.match(pane, /disclosuresRef.current.sessionId !== sessionId[^\n]*choices: new Map\(\)/);
  assert.match(pane, /<TurnProcessDisclosureContext.Provider key=\{sessionId\} value=\{disclosuresRef.current.choices\}>[\s\S]*\.\.\.historyRows[\s\S]*<TranscriptRow[\s\S]*<\/TurnProcessDisclosureContext.Provider>/);
  assert.match(turn, /turnKey=\{entry.requestId \? `request:\$\{entry.requestId\}` : `turn:\$\{entry.id\}`\}/);
  assert.match(process, /turnProcessDisclosureChoice\(choices, turnKey\)/);
  assert.match(process, /useAutomaticDisclosure\(\s*false,\s*revealRequest,\s*memory,\s*1400/);
});

test("clicking process contents does not permanently pin the outer turn open", async () => {
  const process = await read("../src/features/chat/transcript/TurnProcess.tsx");
  const activity = await read("../src/features/chat/transcript/ActivityGroup.tsx");
  assert.match(process, /onToggle=\{\(\) => \{\s*if \(hasBody && !isActive\) \{\s*motion\.prepare\(\);\s*disclosure\.toggle\(\);\s*\}\s*\}\}/);
  assert.match(await read("../../../packages/chat-ui/src/transcript.tsx"), /aria-expanded=\{hasBody && !isActive \? processOpen : undefined\}/);
  assert.match(process, /children\(processOpen\)/);
  assert.match(process, /const processOpen = hasBody && disclosure\.open/);
  assert.match(process, /processPhase && processOpen/);
  assert.doesNotMatch(process, /part\.kind === "compaction"\s*\|\|/);
  assert.doesNotMatch(activity, /TurnProcessDetailsContext/);
  assert.match(activity, /useAutomaticDisclosure\(false, revealRequest\)/);
});

test('the fallback failure card uses process steps and yields to inline errors', async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(async () => {
    t.mock.timers.reset();
    await server.close();
  });
  const { TurnOutcomeCard } = await server.ssrLoadModule("/src/components/TurnOutcomeCard.tsx");
  t.mock.timers.enable({ apis: ["Date"], now: start + 84000 });
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
  const messages = [row("u", "user", "request"), row("p", "assistant", "progress"),
    row("t", "tool", "result", { toolName: "Read", toolCallId: "call" })];
  const result = { status: "failed", turnId: "turn", finishedAt: Date.now() };
  const render = (rows) => renderToStaticMarkup(h(I18nextProvider, { i18n },
    h(TurnOutcomeCard, { messages: rows, result, stepCount: 2 })));
  assert.ok(render(messages).includes(i18n.t("chat.resultSteps", { count: 2 })));
  assert.equal(render([...messages, row("e", "assistant", "", { error: { code: "MODEL_ERROR" } })]), "");
});
