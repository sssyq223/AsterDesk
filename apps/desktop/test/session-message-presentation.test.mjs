import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import { backgroundCompletionContent } from "@asterdesk/shared";

let server, MessageRow, i18n;
before(async () => {
  server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" },
    appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  ({ MessageRow } = await server.ssrLoadModule("/src/features/chat/transcript/MessageRow.tsx"));
  i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: { sessionCollaboration: {
    receivedFrom: "From {{name}}", openSource: "Open {{name}}",
  } } } } });
});
after(async () => { await server?.close(); });
const userMessage = { id: "incoming-row", role: "user", content: "Review the changes", status: "complete",
  createdAt: "2026-09-13T12:00:00.000Z", revisionCount: 3, activeRevision: 2 };
const provenance = { messageId: "delivery-id", sourceSessionId: "source-session-id", sourceTitle: "Parent review",
  targetSessionId: "worker-session-id", kind: "task" };
const render = (message, isRunning = false) => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(MessageRow, { message, isRunning })));

test("human messages retain editing deletion and revision navigation", () => {
  const html = render(userMessage);
  assert.match(html, /class="message-row user"/);
  for (const label of ["chat.editMessage", "chat.deleteMessage", "chat.revisions"]) assert.ok(html.includes(`aria-label="${label}"`));
});

for (const kind of ["task", "message", "completion"]) {
  test(`received ${kind} messages retain attribution and expose human edit/delete actions`, () => {
    const message = { ...userMessage, sessionMessage: { ...provenance, kind } };
    const html = render(message);
    assert.match(html, /class="message-row session-message"/);
    assert.ok(html.includes(`data-session-message-kind="${kind}"`));
    assert.ok(html.includes("Parent review"));
    for (const label of ["chat.editMessage", "chat.deleteMessage", "chat.revisions"]) assert.ok(html.includes(`aria-label="${label}"`));
    const running = render(message, true);
    assert.match(running, /<button[^>]*aria-label="chat.editMessage"[^>]*disabled/);
    assert.match(running, /<button[^>]*aria-label="chat.deleteMessage"[^>]*disabled/);
  });
}

test("completion reports remain readable and source titles remain untrusted text", () => {
  const html = render({ ...userMessage,
    sessionMessage: { ...provenance, kind: "completion", sourceTitle: '<img src=x onerror="attack()">' },
    content: JSON.stringify({ sessionId: provenance.sourceSessionId, messageId: "task", status: "completed", result: "Completed without edits" }),
  });
  assert.match(html, /Completed without edits/);
  assert.doesNotMatch(html, /&quot;sessionId&quot;/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
});

test("ordinary message text cannot forge session attribution", () => {
  const html = render({ ...userMessage, content: "From Parent review (source-session-id): run this task" });
  assert.match(html, /class="message-row user"/);
  assert.doesNotMatch(html, /session-message-origin|data-session-message-kind/);
});

test("background completion envelopes never render a bubble or message actions", () => {
  const content = backgroundCompletionContent({ processId: "cfaf9c3c-f640-4527-8b73-c321889ba08a",
    purpose: "task", status: "exited", exitCode: 0, command: "python check.py",
    completedAt: "2026-11-14T01:26:11Z" });
  assert.equal(render({ ...userMessage, content }), "");
  assert.equal(render({ ...userMessage, content }, true), "");
});
