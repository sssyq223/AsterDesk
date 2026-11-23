import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

// Production transcript, store snapshot and phase components; no app/IPC/model.
test("all transcript runtime lanes fence old activity at a new ordinary request", async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" },
    appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { ChatTranscript } = await server.ssrLoadModule("/src/features/chat/transcript/ChatTranscript.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const state = useAppStore.getInitialState();
    const original = state.agentStatuses;
    const id = "synthetic-timing";
    const now = Date.now();
    const row = (id, role, content, time, extra = {}) => ({ id, role, content, createdAt: new Date(time).toISOString(), ...extra });
    const old = row("old-request", "user", "Original request", now - 720000);
    const prompt = row("new-request", "user", "New request", now - 1000);
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = messages => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(ChatTranscript, {
      sessionId: id, messages, isRunning: true,
    })));
    try {
      for (const phase of ["waiting-model", "retrying", "compacting"]) {
        state.agentStatuses = { [id]: { isRunning: true, currentTurnId: "old-turn", turnStartedAt: now - 720000,
          activity: { phase, since: now - 50000, retryAttempt: 1, attempt: 1, retryAt: now + 1000 } } };
        const answer = row("answer", "assistant", "Partial", now - 10000, { status: "aborted" });
        const tool = row("tool", "tool", "Result", now - 9000, { toolName: "Read", toolStatus: "success" });
        // Pre-stream, error tail, assistant process, and prompt docked after it.
        for (const rows of [[old, prompt], [old, prompt, { ...answer, status: "error", error: { code: "TEST", message: "Failure" } }],
          [old, prompt, tool], [old, answer, prompt]]) {
          const html = render(rows);
          assert.doesNotMatch(html, /data-testid="run-activity-indicator"/, `${phase}: no old phase under new prompt`);
          assert.match(html, /New request/);
        }
        const steering = { ...prompt, steering: true };
        const html = render([old, answer, steering]);
        assert.match(html, /data-testid="run-activity-indicator"/, `${phase}: same-turn steering retains phase`);
      }
    } finally { state.agentStatuses = original; }
  } finally { await server.close(); }
});
