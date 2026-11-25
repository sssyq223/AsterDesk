import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

test("completed commands stay completed while the activity group or later reply is live", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalogs["zh-CN"] } } });
    const command = { id: "command", role: "tool", content: "", createdAt: new Date(1000).toISOString(),
      toolName: "Bash", toolArgs: { command: "cargo check" }, toolStatus: "success", status: "complete" };
    const render = (messages, props = {}) => renderToStaticMarkup(createElement(I18nextProvider, { i18n },
      createElement(ActivityGroup, { items: messages.map(message => ({ kind: "tool", message })), isActive: true, turnActive: true, ...props })));
    const header = html => html.match(/<button[^>]*class="tool-activity-header"[^>]*>([\s\S]*?)<\/button>/)?.[1] || "";
    // The containing activity can remain live while the command itself has ended.
    for (const toolStatus of ["success", "error", "denied"]) {
      const html = render([{ ...command, toolStatus }]);
      assert.match(header(html), /已运行命令/);
      assert.doesNotMatch(header(html), /正在运行命令/);
      assert.doesNotMatch(html, /is-tool-running/);
    }
    // A later reply/thought must not revive the earlier command from stale streaming.
    const stale = { ...command, status: "streaming" };
    const laterReply = renderToStaticMarkup(createElement(I18nextProvider, { i18n },
      createElement("div", null,
        createElement(ActivityGroup, { items: [{ kind: "tool", message: stale }], isActive: false, turnActive: true }),
        createElement("p", null, "构建发现问题，现已修正，继续检查"))));
    assert.match(header(laterReply), /已运行命令/);
    assert.doesNotMatch(laterReply, /正在运行命令|is-tool-running/);
    const completedAt = render([{ ...command, toolStatus: "running", status: "streaming", toolCompletedAt: new Date(2000).toISOString() }]);
    assert.match(header(completedAt), /已运行命令/);
    assert.doesNotMatch(completedAt, /is-tool-running/);
    // Parallel commands remain live until their own terminal event.
    const parallel = render([command, { ...command, id: "parallel", toolStatus: "running", status: "streaming" }]);
    assert.match(header(parallel), /正在运行命令/);
    assert.match(parallel, /is-tool-running/);
    const settled = render([command, { ...command, id: "parallel" }]);
    assert.doesNotMatch(header(settled), /正在运行命令/);
    // Completion order can differ from append order: the last row is not
    // necessarily the operation that is still running.
    const search = { ...command, id: "search", toolName: "Grep", toolArgs: { pattern: "needle" }, toolStatus: "running", status: "streaming" };
    const listed = { ...command, id: "listed", toolName: "Glob", toolArgs: { pattern: "**/*.ts" } };
    const pending = render([search, listed]);
    assert.match(header(pending), /正在搜索文件/);
    assert.doesNotMatch(header(pending), /已搜索文件|已列出文件/);
    assert.match(pending, /is-tool-running/);
    const read = { ...search, id: "read", toolName: "Read", toolArgs: { path: "src/a.ts" } };
    const write = { ...search, id: "write", toolName: "Write", toolArgs: { path: "src/b.ts", content: "test" } };
    const mixed = render([search, read, write, listed]);
    assert.match(header(mixed), /正在搜索文件/);
    assert.match(header(mixed), /正在阅读文件/);
    assert.match(header(mixed), /正在写入文件/);
    assert.doesNotMatch(header(mixed), /已搜索文件|已读取文件|已列出文件/);
    const allFinished = render([search, read, write, listed].map(message => ({ ...message, toolStatus: "success", status: "complete" })));
    assert.match(header(allFinished), /已搜索文件/);
    assert.match(header(allFinished), /已读取文件/);
    assert.match(header(allFinished), /已列出文件/);
    assert.doesNotMatch(header(allFinished), /正在|chat-tool-label running/);
    assert.doesNotMatch(allFinished, /is-tool-running/);
  } finally {
    await server.close();
  }
});
