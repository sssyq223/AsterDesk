import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

test("subagent headers state the outcome once, with one settled fraction and elapsed time", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { default: catalog } = await server.ssrLoadModule("../../packages/i18n/src/locales/zh-CN/index.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalog } } });
    for (const [statuses, label] of [
      [["completed"], "子智能体已完成"],
      [["completed", "completed"], "子智能体已完成"],
      [["completed", "failed"], "子智能体已结束，但存在问题"],
      [["stopped"], "子智能体已结束，但存在警告"],
      [["completed", "running"], "子智能体正在工作"],
    ]) {
      const items = statuses.map((status, index) => ({ kind: "tool", message: {
        id: `task-${index}`, role: "tool", content: "", toolName: "Task",
        toolStatus: "success", toolCallId: `task-${index}`,
        createdAt: "2026-11-12T00:00:00.000Z", toolDurationMs: 323000,
        toolArgs: { agent: "explorer", description: "Inspect a file" },
        toolResult: { details: { delegationId: `task-${index}`, status } },
      } }));
      const html = renderToStaticMarkup(createElement(I18nextProvider, { i18n },
        createElement(ActivityGroup, { items, isActive: false })));
      const header = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
      assert.ok(header, "the collapsed disclosure has a header");
      const text = header.replace(/<[^>]*>/g, "");
      assert.ok(text.includes(label), text);
      assert.equal((text.match(/子智能体/g) ?? []).length, 1, text);
      assert.doesNotMatch(text, /Subagent|个子智能体/);
      if (!statuses.includes("running")) {
        assert.ok(text.includes(`·${statuses.length}/${statuses.length}·5m 23s`), text);
        assert.equal((text.match(/已完成|已结束/g) ?? []).length, 1, text);
      } else {
        assert.doesNotMatch(text, /已完成|已结束/);
      }
    }
  } finally {
    await server.close();
  }
});
