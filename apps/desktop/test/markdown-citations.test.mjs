import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

test("provider citation markers are hidden in rendered Markdown", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const originalDocument = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: {} } };
    const { Markdown } = await server.ssrLoadModule("/src/components/Markdown.tsx");
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      resources: { en: { translation: catalogs.en } },
    });
    const source =
      "First sentence. citeturn936035view0turn936035view1\n\nSecond sentence. citeturn936035view0";
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Markdown, { source }),
      ),
    );

    assert.match(html, /First sentence\./);
    assert.match(html, /Second sentence\./);
    assert.doesNotMatch(html, /cite|turn936035view/);
    assert.match(html, new RegExp(`data-source-end="${source.length}"`));
  } finally {
    globalThis.document = originalDocument;
    await server.close();
  }
});
