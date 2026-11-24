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

    const thoughtRun = { tasks: [brief], items: [{ kind: "thinking", message: thought }] };
    assert.doesNotMatch(render(thoughtRun), /Check/);
    const live = { ...thoughtRun, items: [{ kind: "thinking", message: { ...thought, status: "streaming" } }] };
    assert.match(render(live, true), /tool-activity-thinking-inline/);
    assert.match(render(live, true), /Check/);
    initial.settings = { ...settings, showThinking: true };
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
