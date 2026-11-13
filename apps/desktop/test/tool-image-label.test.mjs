import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

test("image tools share specific labels and the images icon in rows and activity groups", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { zhCN } = await server.ssrLoadModule("/@fs/" + fileURLToPath(new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url)).replaceAll("\\", "/"));
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    const render = (component, props) => renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(component, props)),
    );
    for (const toolStatus of ["running", "success"]) {
      const message = { id: "view-image", role: "tool", content: "", toolName: "ViewImage",
        toolStatus, toolArgs: { path: "C:/images/scene.png" }, createdAt: "2026-11-13T00:00:00Z" };
      for (const html of [
        render(ToolRow, { message }),
        render(ActivityGroup, { items: [{ kind: "tool", message }], isActive: toolStatus === "running" }),
        render(ActivityGroup, { items: [{ kind: "tool", message }], isActive: toolStatus === "running", embedded: true }),
      ]) {
        assert.match(html, toolStatus === "running" ? /正在查看图片/ : /已查看图片/);
        assert.match(html, /lucide-images/);
        assert.doesNotMatch(html, /lucide-wrench|已调用工具|正在调用/);
      }
    }
  } finally {
    await server.close();
  }
});
