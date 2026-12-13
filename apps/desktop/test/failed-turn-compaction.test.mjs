import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

test("error-only request retains its clock through manual compaction and continuation", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ChatTranscript } = await server.ssrLoadModule("/src/features/chat/transcript/ChatTranscript.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { compactionProgressMark, contextCompactionMark } = await server.ssrLoadModule("@asterdesk/shared");
    const state = useAppStore.getInitialState();
    const saved = { ...state };
    const sessionId = "failed-turn-compaction";
    const start = Date.parse("2026-12-12T00:00:00Z");
    const row = (id, role, content, offset, extra = {}) => ({
      id, role, content, createdAt: new Date(start + offset).toISOString(), ...extra,
    });
    const messages = [row("request", "user", "ORIGINAL_REQUEST", 0),
      row("error", "assistant", "", 38000, { status: "error",
        error: { code: "PROVIDER_REQUEST_INVALID", message: "REQUEST_REJECTED" } })];
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = () => renderToStaticMarkup(h(I18nextProvider, { i18n },
      h(ChatTranscript, { sessionId, messages: state.messages, isRunning: state.isRunning })));
    const progress = { version: 1, id: "manual-slot", throughMessageId: "error", phase: "running", attempt: 1 };
    const mark = contextCompactionMark({ id: "checkpoint", throughMessageId: "error", summary: "Summary",
      createdAt: new Date(start + 50000).toISOString(), tokensBefore: 1000,
      details: { presentation: progress } });
    const elapsed = i18n.t("chat.turnDurationSeconds", { seconds: 38 });
    const assertFailedTurn = html => {
      assert.ok(html.includes(elapsed), "the original request must retain its 38-second clock");
      assert.equal(html.split("REQUEST_REJECTED").length - 1, 1, "keep one structured error card");
      assert.ok(html.indexOf(elapsed) < html.indexOf("REQUEST_REJECTED"));
    };
    try {
      Object.assign(state, {
        activeSessionId: sessionId, messages, isRunning: false, manualCompactions: {},
        runningSessions: {}, sessionCompactions: {},
        agentStatuses: { [sessionId]: { sessionId, isRunning: false, pendingToolConfirmations: 0 } },
        latestTurnResults: { [sessionId]: { turnId: "failed", status: "failed", finishedAt: start + 38000 } },
      });
      assertFailedTurn(render());
      state.manualCompactions = { [sessionId]: { requestId: 1, requestedAt: start + 40000 } };
      state.isRunning = true;
      assertFailedTurn(render());
      state.manualCompactions[sessionId].compactionId = progress.id;
      state.sessionCompactions = { [sessionId]: [compactionProgressMark(progress)] };
      const running = render();
      assertFailedTurn(running);
      assert.ok(running.indexOf(elapsed) < running.indexOf('data-compaction-id="manual-slot"'),
        "manual progress must be below the original duration header");
      assert.match(running, /data-manual-compaction-pending="true" data-compaction-id="manual-slot"/);
      assert.ok(running.indexOf('data-compaction-id="manual-slot"') > running.indexOf("REQUEST_REJECTED"));

      state.isRunning = false;
      state.manualCompactions = {};
      state.sessionCompactions = { [sessionId]: [mark] };
      assertFailedTurn(render());
      state.messages = [...messages, row("continue", "user", "CONTINUE_REQUEST", 60000)];
      state.isRunning = true;
      state.agentStatuses = { [sessionId]: { sessionId, isRunning: true, currentTurnId: "next",
        turnStartedAt: start + 60000, pendingToolConfirmations: 0,
        activity: { phase: "waiting-model", since: start + 60000 } } };
      assertFailedTurn(render());
      state.messages = [...state.messages,
        row("next-answer", "assistant", "NEXT_ANSWER", 68000, { status: "complete" })];
      state.isRunning = false;
      state.agentStatuses = { [sessionId]: { sessionId, isRunning: false, pendingToolConfirmations: 0 } };
      state.latestTurnResults = { [sessionId]: { turnId: "next", status: "completed", finishedAt: start + 68000 } };
      const continued = render();
      assertFailedTurn(continued);
      assert.equal(continued.split('data-compaction-id="manual-slot"').length - 1, 1);
      assert.ok(continued.indexOf('data-compaction-id="manual-slot"') > continued.indexOf("CONTINUE_REQUEST"),
        "completed checkpoint must join the continuation process across the old error card");
      assert.ok(continued.indexOf('data-compaction-id="manual-slot"') < continued.indexOf("NEXT_ANSWER"));
      assert.match(continued, /class="turn-process-step" hidden="" inert=""><button[^>]*data-compaction-id="manual-slot"/);

      // A same-request retry can recover without creating another user row.
      // Its hidden error must not disable normal completed-answer actions.
      state.messages = [...messages, row("retry-answer", "assistant", "RECOVERED_ANSWER", 68000, { status: "complete" })];
      state.sessionCompactions = {};
      const recovered = render();
      assert.doesNotMatch(recovered, /REQUEST_REJECTED/);
      assert.match(recovered, /RECOVERED_ANSWER/);
      assert.match(recovered, /aria-label="Copy"/);
    } finally { Object.assign(state, saved); }
  } finally { await server.close(); }
});
