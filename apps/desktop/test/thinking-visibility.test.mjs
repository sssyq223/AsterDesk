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
  // Off: the reasoning stays in the group; the group paints it as an inline note
  // instead of a row. Projection must never be the thing that deletes text.
  assert.deepEqual(hidden[0].items, [thought("a"), tool, thought("b")]);
  assert.equal(hidden[1], prose);
  assert.equal(hidden[0].endedAt, activity.endedAt);
  const shown = projectThinkingVisibility(parts, true);
  // On: reasoning joins the group as rows between the calls. It is never lifted
  // into a part of its own beside the prose.
  assert.equal(shown.length, 2);
  assert.equal(shown[0].kind, "activity");
  assert.deepEqual(shown[0].items, [thought("a"), tool, thought("b")]);
  assert.equal(shown[1], prose);
  assert.equal(JSON.stringify(parts), snapshot, "visibility must never delete persisted reasoning");
});

test("empty/hidden thinking leaves no process wrapper; enabled thought runs count once", () => {
  const parts = [{ kind: "activity", items: [thought("a"), thought("b"), thought("empty", " ")] }];
  // Blank reasoning never renders; a group left with nothing at all is dropped.
  assert.deepEqual(projectThinkingVisibility(parts, false)[0].items, [thought("a"), thought("b")]);
  const shown = projectThinkingVisibility(parts, true);
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].items, [thought("a"), thought("b")]);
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
    const { ThinkingPreview, latestThinkingPreviewLine } = await server.ssrLoadModule("/src/features/chat/transcript/ThinkingPreview.tsx");
    const { ThinkingDisplayModeRow } = await server.ssrLoadModule("/src/components/settings/ThinkingDisplayModeRow.tsx");
    const { AssistantTurn } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { TranscriptSearchContext } = await server.ssrLoadModule("/src/lib/transcript-search-context.ts");
    const { buildTranscriptEntries } = await server.ssrLoadModule("/src/lib/assistant-turns.ts");
    const { validateSettingsWrite } = await server.ssrLoadModule("/src/lib/api.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    const render = node => renderToStaticMarkup(h(I18nextProvider, { i18n }, node));
    // This is a separate in-memory SSR store, not the running desktop's store.
    const initial = useAppStore.getInitialState();
    const message = thought("reasoning", "UNIQUE_RETURNED_REASONING", "streaming").message;
    initial.settings = { showThinking: false };
    assert.equal(latestThinkingPreviewLine("FIRST_LINE\r\n\r\n## **SECOND_LINE**\r\n  "), "**SECOND_LINE**");
    for (const mixed of [false, true]) {
      for (const source of ["FIRST_LINE", "FIRST_LINE\n**SECOND_LINE**", "FIRST_LINE\n**SECOND_LINE**\n\n", "FIRST_LINE\nSECOND_LINE\nTHIRD_LINE"]) {
        const items = [...(mixed ? [tool] : []), thought("ticker", source, "streaming")];
        const html = render(h(ActivityGroup, { items, isActive: true }));
        assert.ok(html.includes(latestThinkingPreviewLine(source).replaceAll("**", "")));
        if (source.includes("SECOND_LINE")) assert.doesNotMatch(html, /FIRST_LINE/);
        if (source.includes("THIRD_LINE")) assert.doesNotMatch(html, /SECOND_LINE/);
        assert.doesNotMatch(html, /thinking-prose/);
        const settled = render(h(ActivityGroup, { items, isActive: false, responseStarted: true }));
        assert.doesNotMatch(settled, /FIRST_LINE|SECOND_LINE|THIRD_LINE|tool-activity-thinking-inline/);
      }
    }
    initial.settings = { showThinking: true };
    const expandedThought = render(h(ActivityGroup, {
      items: [thought("full", "FIRST_LINE\n\n**SECOND_LINE**", "streaming")], isActive: true,
    }));
    assert.match(expandedThought, /thinking-prose/);
    assert.match(expandedThought, /FIRST_LINE/);
    assert.match(expandedThought, /SECOND_LINE/);
    initial.settings = { showThinking: false };
    for (const items of [[thought("md", "前文**123**后文 *斜体* 与 `code`", "streaming")],
      [tool, thought("md", "前文**123**后文 *斜体* 与 `code`", "streaming")]]) {
      const preview = render(h(ActivityGroup, { items, isActive: true }));
      assert.match(preview, /前文<strong(?: [^>]*)?>123<\/strong>后文/);
      assert.match(preview, /<em(?: [^>]*)?>斜体<\/em>/);
      assert.match(preview, /<code(?: [^>]*)?>code<\/code>/);
      assert.doesNotMatch(preview, /\*\*123\*\*/);
    }
    const partial = render(h(ThinkingPreview, { source: "**123" }));
    assert.doesNotMatch(partial, /<strong>/, "do not invent an unreceived closing delimiter");
    assert.match(render(h(ThinkingPreview, { source: "**123**后文" })), /<strong>123<\/strong>后文/);
    const safe = render(h(ThinkingPreview, { source: "`**literal**` [链接](https://example.com) ![图片](https://example.com/a.png) <script>alert(1)</script>" }));
    assert.match(safe, /<code>\*\*literal\*\*<\/code>/);
    assert.doesNotMatch(safe, /<(?:a|img|script|button)\b/, "disclosure previews must stay noninteractive");
    assert.match(render(h(ThinkingPreview, { source: "第一段\n\n第二段" })), /第一段[\s\S]*\s第二段/);
    for (const thinkingDisplayMode of ["compact", "detailed"]) {
      for (const showThinking of [undefined, false, true]) {
        initial.settings = { thinkingDisplayMode, showThinking };
        for (const streaming of [true, false]) {
          const closed = render(h(ThinkingRow, { message, streaming }));
          assert.doesNotMatch(closed, /UNIQUE_RETURNED_REASONING/);
          const expanded = render(h(ThinkingRow, { message, streaming, autoOpen: true }));
          // The row itself always renders its text; only its placement depends on
          // the toggle, and that is the turn projection's decision.
          assert.match(closed, /aria-expanded="false"/);
          assert.match(expanded, /UNIQUE_RETURNED_REASONING/);
          assert.match(expanded, /thinking-prose/);
          const group = render(h(ActivityGroup, { items: [{ kind: "thinking", message }], isActive: streaming, responseStarted: !streaming }));
          // On: a reasoning-only run is a tool block whose body is the thought.
          // Off: reasoning is a transient live ticker. While it is the live phase
          // the text shows inside the group; once settled there is no block, no
          // row and no archived text at all.
          if (showThinking) {
            assert.match(group, /tool-row thinking/);
          } else if (streaming) {
            assert.match(group, /tool-activity-thinking-inline/);
            assert.match(group, /UNIQUE_RETURNED_REASONING/);
            assert.doesNotMatch(group, /tool-row thinking/);
          } else {
            assert.equal(group, "", "a settled thought must not become a block");
          }
        }
        const entries = buildTranscriptEntries([
          { id: "u", role: "user", content: "request", createdAt: message.createdAt },
          message,
          { ...tool.message, createdAt: message.createdAt },
          { id: "answer", role: "assistant", content: "FINAL_ANSWER", status: "done", createdAt: message.createdAt },
        ]).entries;
        // Collapsed groups intentionally do not mount their detail payloads.
        // Reveal this thought via the real navigation context before asserting
        // that its persistent row lives inside the tool group's body.
        const html = render(h(TranscriptSearchContext.Provider, {
          value: showThinking ? { messageId: message.id, requestId: 1 } : null,
        }, h(AssistantTurn, { entry: entries[1], isActive: true })));
        assert.match(html, /FINAL_ANSWER/);
        assert.match(html, /tool-activity/);
        // Reasoning never becomes a block beside the prose. With the toggle on it
        // is a row inside the tool block. With it off the thought is a transient
        // ticker: this fixture already emitted FINAL_ANSWER, so the reasoning is
        // no longer live and must leave nothing behind.
        const thinkingAt = html.indexOf("tool-row thinking");
        const groupAt = html.indexOf("tool-activity-group");
        const inlineAt = html.indexOf("tool-activity-thinking-inline");
        if (showThinking === true) {
          assert.notEqual(thinkingAt, -1, "reasoning must render inside the group");
          assert.ok(thinkingAt > groupAt, "reasoning belongs to the tool block");
          assert.equal(inlineAt, -1, "the inline note is only for the off mode");
        } else {
          assert.equal(thinkingAt, -1, "off mode has no per-thought row");
          assert.equal(inlineAt, -1, "an answered thought is no longer live");
          assert.doesNotMatch(html, /UNIQUE_RETURNED_REASONING/);
        }
        if (showThinking !== true) {
          // Before the answer starts the same thought is still live, so the
          // transient note is what carries it inside the tool block.
          const liveEntries = buildTranscriptEntries([
            { id: "u", role: "user", content: "request", createdAt: message.createdAt },
            message,
          ]).entries;
          const liveHtml = render(h(AssistantTurn, { entry: liveEntries[1], isActive: true }));
          assert.match(liveHtml, /tool-activity-thinking-inline/);
          assert.doesNotMatch(liveHtml, /thinking-prose/);
          assert.match(liveHtml, /UNIQUE_RETURNED_REASONING/);
          assert.ok(liveHtml.indexOf("tool-activity-thinking-inline") > liveHtml.indexOf("tool-activity-group"));
          assert.doesNotMatch(liveHtml, /tool-row thinking/);
          // Settled: the note is gone, and no block or row replaces it.
          const settledHtml = render(h(AssistantTurn, { entry: entries[1], isActive: false }));
          assert.doesNotMatch(settledHtml, /tool-activity-thinking-inline/);
          assert.doesNotMatch(settledHtml, /tool-row thinking/);
          assert.doesNotMatch(settledHtml, /UNIQUE_RETURNED_REASONING/);
        }
      }
    }
    const setting = render(h(ThinkingDisplayModeRow, { settings: { showThinking: false }, saveSettings: async () => {} }));
    assert.match(setting, /role="switch"/);
    assert.match(setting, /aria-checked="false"/);
    assert.ok(setting.indexOf('role="switch"') < setting.indexOf('settings-menu-select-anchor'));
    assert.throws(() => validateSettingsWrite({ showThinking: "true" }), /showThinking is invalid/);
  } finally { await server.close(); }
});
