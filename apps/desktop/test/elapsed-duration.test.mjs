import assert from "node:assert/strict";
import test from "node:test";
import { createInstance } from "i18next";
import { formatElapsedDuration } from "../src/lib/elapsed-duration.ts";
import { zhCN } from "../../../packages/i18n/src/locales/zh-CN/index.ts";
import { en } from "../../../packages/i18n/src/locales/en/index.ts";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

test("elapsed labels carry seconds into minutes, hours and days in the active locale", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN }, en: { translation: en } } });
  for (const [seconds, expected] of [
    [0, "0秒"], [59, "59秒"], [60, "1分0秒"], [3599, "59分59秒"],
    [3600, "1小时0分0秒"], [5578, "1小时32分58秒"], [7201, "2小时0分1秒"],
    [86399, "23小时59分59秒"], [86400, "1天0小时0分0秒"],
    [90061, "1天1小时1分1秒"], [176461, "2天1小时1分1秒"],
  ]) assert.equal(formatElapsedDuration(seconds, i18n.t.bind(i18n)), expected);
  await i18n.changeLanguage("en");
  assert.equal(formatElapsedDuration(90061, i18n.t.bind(i18n)), "1d 1h 1m 1s");
});

test("the actual turn header displays hours and days for completed turns", async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" },
    appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { TurnProcessLabel } = await server.ssrLoadModule("/src/features/chat/transcript/TurnProcess.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    for (const [seconds, expected] of [[5578, "用时1小时32分58秒"], [90061, "用时1天1小时1分1秒"]]) {
      const start = Date.parse("2026-11-12T00:00:00Z");
      const html = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(TurnProcessLabel, {
        timing: { startedAt: start, endedAt: start + seconds * 1000 }, status: "completed", count: 432,
      })));
      assert.ok(html.includes(expected), html);
      assert.ok(html.includes("432"));
    }
  } finally { await server.close(); }
});
