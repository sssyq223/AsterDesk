import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

test("manual compaction stays at the tail without reviving folded history carrying an old runtime id", async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" },
    appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { ChatTranscript } = await server.ssrLoadModule("/src/features/chat/transcript/ChatTranscript.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { compactionProgressMark, contextCompactionMark } = await server.ssrLoadModule("@asterdesk/shared");
    const state = useAppStore.getInitialState(), saved = { ...state };
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const sessionId = "manual-history", startedAt = Date.now() - 120000;
    const row = (id, role, content, offset, extra = {}) => ({ id, role, content,
      createdAt: new Date(startedAt + offset).toISOString(), status: "complete", ...extra });
    const messages = [row("u", "user", "Inspect the project", 0),
      row("intermediate", "assistant", "EARLIER_PROGRESS", 1000),
      row("tool", "tool", "TOOL_RESULT", 2000, { toolName: "Read", toolCallId: "tool", toolStatus: "success" }),
      row("answer", "assistant", "FINAL_ANSWER", 3000)];
    const owner = { requestId: 1, requestedAt: Date.now() - 5000, compactionId: "manual-slot" };
    const progress = { version: 1, id: owner.compactionId, throughMessageId: "intermediate", phase: "running", attempt: 1 };
    const render = () => renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(ChatTranscript, { sessionId, messages: state.messages, isRunning: state.isRunning })));
    const assertFolded = html => {
      assert.doesNotMatch(html, /class="message-row assistant assistant-turn streaming"/);
      assert.match(html, /class="turn-process-step" hidden="" inert=""><span data-message-id="intermediate">/,
        "earlier progress must remain folded");
      assert.match(html, /FINAL_ANSWER/);
    };
    try {
      Object.assign(state, { activeSessionId: sessionId, messages, isRunning: false,
        manualCompactions: {}, sessionCompactions: {}, runningSessions: {}, agentStatuses: {}, latestTurnResults: {} });
      assertFolded(render());
      for (const terminalKnown of [false, true]) {
        state.latestTurnResults = terminalKnown
          ? { [sessionId]: { turnId: "settled-turn", status: "completed", finishedAt: startedAt + 3000 } } : {};
        state.manualCompactions = { [sessionId]: owner };
        state.isRunning = true;
        state.agentStatuses = { [sessionId]: { sessionId, isRunning: false, currentTurnId: "settled-turn",
          turnStartedAt: startedAt, pendingToolConfirmations: 0,
          activity: { phase: "compacting", reason: "manual", since: owner.requestedAt } } };
        state.sessionCompactions = { [sessionId]: [compactionProgressMark(progress)] };
        const running = render();
        assertFolded(running);
        assert.equal((running.match(/data-manual-compaction-pending/g) ?? []).length, 1);
        assert.ok(running.indexOf("data-manual-compaction-pending") > running.indexOf("FINAL_ANSWER"),
          "manual progress must stay after the answer despite its older durable anchor");
        assert.equal((running.match(/data-compaction-id="manual-slot"/g) ?? []).length, 1);
        assert.doesNotMatch(running, /data-manual-compaction-pending[\s\S]*class="transcript-compaction-row/);
        state.isRunning = false;
        state.manualCompactions = {};
        // Completion can beat the idle status/poll that drops the old runtime id,
        // including sessions restored without an in-memory terminal result.
        state.sessionCompactions = { [sessionId]: [contextCompactionMark({ id: "checkpoint", throughMessageId: "answer",
          summary: "Summary", createdAt: new Date().toISOString(), tokensBefore: 1000, details: { manual: true, presentation: progress } })] };
        const completed = render();
        assertFolded(completed);
        assert.match(completed, /Context manually compacted/);
        assert.doesNotMatch(completed, /data-manual-compaction-pending/);
        assert.equal((completed.match(/data-compaction-id="manual-slot"/g) ?? []).length, 1);
      }
    } finally { Object.assign(state, saved); }
  } finally { await server.close(); }
});
