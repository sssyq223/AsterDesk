import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { formatChatTimestamp } from "../src/lib/chat-timestamps.ts";
import { buildConversationMinimapMarkers } from "../src/lib/conversation-minimap.ts";

const options = { now: Date.parse("2026-09-17T06:00:00Z"), timeZone: "Asia/Shanghai" };
test("recorded dates display today/yesterday and full local dates for older messages", () => {
  const today = formatChatTimestamp("2026-09-17T00:16:23Z", "zh-CN", options);
  assert.equal(today.short, "今天 08:16");
  assert.equal(today.dateTime, "2026-09-17T00:16:23.000Z");
  assert.match(today.full, /2026/);
  assert.match(today.full, /08:16:23/);
  assert.equal(formatChatTimestamp("2026-09-16T00:16:23Z", "zh-CN", options).short, "昨天 08:16");
  assert.match(formatChatTimestamp("2025-12-31T00:16:23Z", "zh-CN", options).short, /2025\/12\/31 08:16/);
  assert.match(formatChatTimestamp("2026-09-18T00:16:23Z", "zh-CN", options).short, /2026\/09\/18 08:16/);
});

test("day labels use local calendar boundaries, including DST and time zones", () => {
  const midnight = { now: Date.parse("2026-09-16T16:02:00Z"), timeZone: "Asia/Shanghai" };
  assert.equal(formatChatTimestamp("2026-09-16T15:59:00Z", "zh-CN", midnight).short, "昨天 23:59");
  const dst = { now: Date.parse("2026-03-09T04:05:00Z"), timeZone: "America/New_York" };
  assert.equal(formatChatTimestamp("2026-03-08T05:30:00Z", "en", dst).short, "yesterday 00:30");
  assert.equal(formatChatTimestamp("2026-09-17T00:16:23Z", "en", { ...options, timeZone: "UTC" }).short, "today 00:16");
});

test("missing and invalid timestamps stay absent; formatting never invents creation times", () => {
  for (const value of [undefined, null, "", " ", "not-a-date"]) assert.equal(formatChatTimestamp(value), null);
  assert.equal(formatChatTimestamp("2026-09-17T00:16:23Z", "en", { now: NaN }), null);
  assert.equal(formatChatTimestamp("2026-09-17T00:16:23Z", "invalid_locale", options).dateTime, "2026-09-17T00:16:23.000Z");
});

test("minimap timestamps stay attached to the actual anchor despite subsequent fragments", () => {
  const markers = buildConversationMinimapMarkers([
    { id: "u", role: "user", content: "question", createdAt: "2026-09-17T00:00:00Z" },
    { id: "a", role: "assistant", content: "first", createdAt: "2026-09-17T00:01:00Z" },
    { id: "b", role: "assistant", content: "later", createdAt: "2026-09-17T00:02:00Z" },
  ]);
  assert.equal(markers[0].createdAt, "2026-09-17T00:00:00Z");
  assert.equal(markers[1].createdAt, "2026-09-17T00:01:00Z");
  assert.equal(markers[1].id, "a");
});

test("real transcript keeps navigation timestamps and shows user and assistant message times", async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { AssistantTurn } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { MessageRow } = await server.ssrLoadModule("/src/features/chat/transcript/MessageRow.tsx");
    const { ChatTimestamp } = await server.ssrLoadModule("/src/components/ChatTimestamp.tsx");
    const { buildTranscriptEntries } = await server.ssrLoadModule("/src/lib/assistant-turns.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: { chat: { userMessage: "User message", assistantMessage: "Assistant message" }, nav: { hoverCardUpdatedAt: "Updated: {{when}}", hoverCardCreatedAt: "Created: {{when}}" } } } } });
    const render = (component, props) => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(component, props)));
    const row = (id, role, content, createdAt, extra = {}) => ({ id, role, content, createdAt, status: "complete", ...extra });
    const user = row("u", "user", "QUESTION", "2026-09-17T00:00:00Z");
    const userHtml = render(MessageRow, { message: user, isRunning: true });
    assert.match(userHtml, /<time class="message-action-timestamp"[^>]*dateTime="2026-09-17T00:00:00.000Z"/);
    assert.match(userHtml, /message-action-timestamp[\s\S]*?class="copy-btn icon"/);
    assert.doesNotMatch(userHtml, /message-line[\s\S]*?message-timestamp/);
    const entries = buildTranscriptEntries([user,
      row("before", "assistant", "PROGRESS", "2026-09-17T00:01:00Z"),
      row("steer", "user", "STEER", "2026-09-17T00:02:00Z", { steering: true }),
      row("tool", "tool", "ok", "2026-09-17T00:03:00Z", { toolName: "Read", toolStatus: "success" }),
      row("final", "assistant", "CONCLUSION", "2026-09-17T00:04:00Z"),
    ]).entries;
    for (const active of [true, false]) {
      const html = render(AssistantTurn, { entry: entries[1], isActive: active });
      assert.match(html, /class="message-action-timestamp"[^>]*dateTime="2026-09-17T00:02:00.000Z"/);
      if (!active) {
        assert.match(html, /class="message-action-timestamp"[^>]*dateTime="2026-09-17T00:04:00.000Z"/);
      }
      assert.doesNotMatch(html, /message-line[\s\S]*?message-timestamp/);
      const final = html.slice(html.indexOf("</section>"));
      assert.match(final, /CONCLUSION/);
      assert.doesNotMatch(final, /hidden=""/);
    }
    assert.equal(render(ChatTimestamp, { value: "invalid", kind: "user" }), "");
    const sessionTime = render(ChatTimestamp, { value: user.createdAt, kind: "updated", className: "thread-item-date" });
    assert.match(sessionTime, /class="thread-item-date"/);
    assert.match(sessionTime, /title="Updated:/);
  } finally { await server.close(); }
});

test("sidebar session rows omit dates while minimap keeps its own timestamp", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const sidebar = await read("../src/components/Sidebar.tsx");
  assert.doesNotMatch(sidebar, /ChatTimestamp/);
  const minimap = await read("../src/components/ConversationMinimap.tsx");
  assert.match(minimap, /<ChatTimestamp[\s\S]*value=\{hovered\.marker\.createdAt\}/);
  const css = await read("../src/styles/sidebar-threads.css");
  assert.doesNotMatch(css, /thread-item-date/);
});
