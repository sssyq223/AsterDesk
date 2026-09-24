import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("file operations keep all result chips after the disclosure/status controls", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    for (const toolName of ["Read", "Grep", "Glob", "Write", "Edit"]) {
      const details = { path: "sample.txt", root: "scratch", bytes: 7373, replacements: 2, count: 26, lineCount: 75, offset: 0 };
      const message = { id: toolName, role: "tool", content: "result", createdAt: "2026-09-17T00:00:00Z",
        toolName, toolStatus: "success", toolArgs: { path: "sample.txt", pattern: "fixture" },
        toolResult: { content: [{ type: "text", text: JSON.stringify(details) }], details } };
      const html = renderToStaticMarkup(h(ToolRow, { message }));
      assert.match(html, /class="tool-row-head is-result"/, toolName);
      assert.equal((html.match(/class="tool-row-chips"/g) ?? []).length, 1, toolName);
      const caret = html.indexOf('class="tool-row-caret"');
      const chips = html.indexOf('class="tool-row-chips"');
      assert.ok(caret >= 0 && chips > caret, `${toolName}: chips must own the right edge, not the caret`);
    }
    const run = renderToStaticMarkup(h(ToolRow, { message: { id: "run", role: "tool", content: "ok",
      createdAt: "2026-09-17T00:00:00Z", toolName: "Bash", toolStatus: "success", toolArgs: { command: "echo fixture" } } }));
    assert.match(run, /tool-row-head is-run/);
    assert.doesNotMatch(run, /tool-row-head[^\"]*is-result/);
    const edited = renderToStaticMarkup(h(ToolRow, { message: {
      id: "edited", role: "tool", content: "", createdAt: "2026-09-17T00:00:00Z",
      toolName: "Edit", toolStatus: "success", toolArgs: { path: "D:\\\\project\\\\file.ts" },
      toolResult: {
        details: {
          root: "workspace",
          path: "D:\\\\project\\\\file.ts",
          changeStats: { version: 1, complete: true, additions: 245, deletions: 45 },
        },
      },
    } }));
    assert.match(edited, /class="tool-row-diff-counts diff-counts"[\s\S]*\+245[\s\S]*−45/);
    assert.ok(
      edited.indexOf('class="tool-row-diff-counts diff-counts"') >
        edited.indexOf('class="tool-row-summary"'),
      "edit counts should follow the path summary at the right edge",
    );
  } finally { await server.close(); }
});
