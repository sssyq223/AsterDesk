import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import { getToolPreviewTarget, resolveAutoPreviewTarget, splitChatText } from "../src/lib/chat-links.ts";

const ROOT = String.raw`D:\mold-agent\MoldPilot`;

test("bare filenames never acquire the current workspace as an automatic target", () => {
  for (const name of ["项目工作台操作手册.pdf", "报告.docx", "README.md", "package.json", "App.tsx:42", "Makefile"]) {
    assert.equal(resolveAutoPreviewTarget(name, ROOT), null, name);
    assert.equal(resolveAutoPreviewTarget(name, ROOT, "docs"), null, name);
    const text = `文件 ${name}，请查看。`;
    assert.deepEqual(splitChatText(text, ROOT, undefined, { requirePath: true }), [{ kind: "text", text }], name);
  }
});

test("explicit references keep their workspace, attachment and tool targets", () => {
  for (const name of ["./README.md", "src/file.ts:42", String.raw`src\file.ts`]) {
    assert.equal(resolveAutoPreviewTarget(name, ROOT)?.kind, "file", name);
  }
  assert.deepEqual(resolveAutoPreviewTarget("@README.md", ROOT), { kind: "file", path: "README.md" });
  assert.deepEqual(resolveAutoPreviewTarget('@"my file.md"', ROOT), { kind: "file", path: "my file.md" });
  assert.deepEqual(resolveAutoPreviewTarget("@/tmp/scratch/pasted/file.png", ROOT), { kind: "file", path: "/tmp/scratch/pasted/file.png" });
  assert.deepEqual(getToolPreviewTarget({ path: "README.md" }, ROOT), { kind: "file", path: "README.md" });
  assert.deepEqual(resolveAutoPreviewTarget("https://example.com/report.pdf", ROOT), { kind: "url", url: "https://example.com/report.pdf" });
});

test("delivery tables and inline code do not invent D-drive links in production Markdown", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const originalDocument = globalThis.document;
  let store, initialState, originalWorkspace;
  try {
    globalThis.document = { documentElement: { dataset: {} } };
    const { Markdown } = await server.ssrLoadModule("/src/components/Markdown.tsx");
    ({ useAppStore: store } = await server.ssrLoadModule("/src/stores/app-store.ts"));
    initialState = store.getInitialState();
    originalWorkspace = initialState.workspace;
    initialState.workspace = { path: ROOT };
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (source, animateStreaming = false) => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(Markdown, { source, animateStreaming })));
    const directory = "C:/Users/LENOVO/Downloads/项目工作台操作手册/";
    const source = `交付目录：\`${directory}\`\n\n| 文件 | 用途 |\n|---|---|\n| **项目工作台操作手册.docx** | Word |\n| 项目工作台操作手册.pdf | PDF |\n| 项目工作台操作手册.html | 网页 |\n| 项目工作台操作手册.md | 源文件 |\n\n\`项目工作台操作手册.pdf\`、\`README.md\``;
    for (const streaming of [false, true]) {
      const html = render(source, streaming);
      assert.match(html, /<table/);
      const strongText = html.match(/<strong[^>]*>([\s\S]*?)<\/strong>/)?.[1].replace(/<[^>]*>/g, "");
      assert.equal(strongText, "项目工作台操作手册.docx");
      assert.match(html, /<code[^>]*>项目工作台操作手册.pdf<\/code>/);
      assert.doesNotMatch(html, /chat-markdown-file-link|chat-code-link|<a\b/);
      assert.doesNotMatch(html, /D:\\mold-agent|D%3A/);
      const explicit = render(`[下载](${directory}项目工作台操作手册.pdf)`, streaming);
      assert.match(explicit, /chat-markdown-file-link/);
      assert.ok(explicit.includes(`title="${directory}项目工作台操作手册.pdf"`));
      const relative = render("[说明](README.md)\n\n`./README.md` 和 src/file.ts", streaming);
      assert.match(relative, /href="README.md"/);
      assert.ok(relative.includes(`title="${ROOT}\\README.md"`));
      assert.match(relative, /href="src\/file.ts"/);
    }
  } finally {
    if (initialState) initialState.workspace = originalWorkspace;
    globalThis.document = originalDocument;
    await server.close();
  }
});
