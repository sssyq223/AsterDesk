import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { projectThinkingVisibility, turnProcessStepCount } = await import("../src/lib/turn-process.ts");
const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
const thought = (id, text = "Returned reasoning", status = "done") => ({ kind: "thinking", message: { id, role: "assistant", content: "", thinking: text, status, createdAt: "2026-10-24T12:00:00Z" } });
const tool = { kind: "tool", message: { id: "tool", role: "tool", content: "ok", toolName: "Read", toolStatus: "done" } };

test("visibility projection preserves source data, prose, tools and timing", () => {
  const activity = { kind: "activity", items: [thought("a"), tool, thought("b")], endedAt: "2026-10-24T12:01:00Z" };
  const prose = { kind: "message", message: { id: "prose", role: "assistant", content: "Visible progress", thinking: "Retained metadata" } };
  const parts = [activity, prose];
  const snapshot = JSON.stringify(parts);
  const hidden = projectThinkingVisibility(parts, false);
  assert.deepEqual(hidden[0].items, [tool]);
  assert.equal(hidden[1], prose);
  assert.equal(hidden[0].endedAt, activity.endedAt);
  const shown = projectThinkingVisibility(parts, true);
  assert.deepEqual(shown.slice(0, 3).map(p => p.items[0].kind), ["thinking", "tool", "thinking"]);
  assert.equal(shown[3], prose);
  assert.equal(JSON.stringify(parts), snapshot, "visibility must never delete persisted reasoning");
});

test("empty/hidden thinking leaves no process wrapper; enabled thought runs count once", () => {
  const parts = [{ kind: "activity", items: [thought("a"), thought("b"), thought("empty", " ")] }];
  assert.deepEqual(projectThinkingVisibility(parts, false), []);
  const shown = projectThinkingVisibility(parts, true);
  assert.equal(shown.length, 1);
  for (const mode of ["compact", "detailed"]) {
    assert.equal(turnProcessStepCount(shown, mode, true, false, true), 1);
    assert.equal(turnProcessStepCount(shown, mode, false, true, true), 1);
    assert.equal(turnProcessStepCount(projectThinkingVisibility(parts, false), mode, true, false, false), 0);
  }
  assert.deepEqual(projectThinkingVisibility([{ kind: "activity", items: [thought("empty", " ")] }], true), []);
});

test("actual transcript components: opt-in disclosure, completed reasoning, settings switch", async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" },
    appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { ThinkingRow } = await server.ssrLoadModule("/src/features/chat/transcript/shared.tsx");
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { ThinkingDisplayModeRow } = await server.ssrLoadModule("/src/components/settings/ThinkingDisplayModeRow.tsx");
    const { AssistantTurn } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { buildTranscriptEntries } = await server.ssrLoadModule("/src/lib/assistant-turns.ts");
    const { validateSettingsWrite } = await server.ssrLoadModule("/src/lib/api.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    const render = node => renderToStaticMarkup(h(I18nextProvider, { i18n }, node));
    // This is a separate in-memory SSR store, not the running desktop's store.
    const initial = useAppStore.getInitialState();
    const message = thought("reasoning", "UNIQUE_RETURNED_REASONING", "streaming").message;
    for (const thinkingDisplayMode of ["compact", "detailed"]) {
      for (const showThinking of [undefined, false, true]) {
        initial.settings = { thinkingDisplayMode, showThinking };
        for (const streaming of [true, false]) {
          const closed = render(h(ThinkingRow, { message, streaming }));
          assert.doesNotMatch(closed, /UNIQUE_RETURNED_REASONING/);
          const expanded = render(h(ThinkingRow, { message, streaming, autoOpen: true }));
          if (showThinking) {
            assert.match(closed, /aria-expanded="false"/);
            assert.match(expanded, /UNIQUE_RETURNED_REASONING/);
            assert.match(expanded, /thinking-prose/);
          } else {
            assert.equal(closed, "");
            assert.equal(expanded, "");
          }
          const group = render(h(ActivityGroup, { items: [{ kind: "thinking", message }], isActive: streaming, responseStarted: !streaming }));
          if (showThinking) assert.match(group, /tool-row thinking/);
          else assert.equal(group, "");
        }
        const entries = buildTranscriptEntries([
          { id: "u", role: "user", content: "request", createdAt: message.createdAt },
          message,
          { ...tool.message, createdAt: message.createdAt },
          { id: "answer", role: "assistant", content: "FINAL_ANSWER", status: "done", createdAt: message.createdAt },
        ]).entries;
        const html = render(h(AssistantTurn, { entry: entries[1], isActive: true }));
        assert.match(html, /FINAL_ANSWER/);
        assert.match(html, /tool-activity/);
        assert.equal(html.includes('class="tool-row thinking'), showThinking === true);
        assert.doesNotMatch(html, /UNIQUE_RETURNED_REASONING/, "closed thinking must not leak into inline text");
      }
    }
    const setting = render(h(ThinkingDisplayModeRow, { settings: { showThinking: false }, saveSettings: async () => {} }));
    assert.match(setting, /role="switch"/);
    assert.match(setting, /aria-checked="false"/);
    assert.ok(setting.indexOf('role="switch"') < setting.indexOf('settings-menu-select-anchor'));
    assert.throws(() => validateSettingsWrite({ showThinking: "true" }), /showThinking is invalid/);
  } finally { await server.close(); }
});
