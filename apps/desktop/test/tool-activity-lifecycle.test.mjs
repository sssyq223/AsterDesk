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
  } finally {
    await server.close();
  }
});
