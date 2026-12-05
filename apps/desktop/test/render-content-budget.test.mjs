import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer, build } from "vite";
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const PAGE = 32 * 1024;
const TOTAL = 128 * 1024;
const root = fileURLToPath(new URL("..", import.meta.url));
const baselinePlugins = () => process.env.ASTERDESK_TEST_RENDER_BASELINE === "1" ? [{
  name: "render-budget-baseline",
  load(id) {
    const file = id.replaceAll("\\", "/").split("?")[0];
    if (file.endsWith("/components/Markdown.tsx") || file.endsWith("/components/ToolDetails.tsx")) {
      return execFileSync("git", ["show", "HEAD:apps/desktop/src/" + file.split("/src/")[1]], { cwd: root, encoding: "utf8" });
    }
  },
}] : [];

// Observe actual parser inputs without replacing any parser or renderer behavior.
const observeBudgets = {
  name: "observe-render-budget-inputs", enforce: "pre",
  transform(code, id) {
    if (!id.replaceAll("\\", "/").endsWith("/components/Markdown.tsx")) return;
    return code
      .replace(/prepareMarkdownCurrency\((\w+)\)/g, "(globalThis.__renderBudgetInputs?.normalize.push($1.length), prepareMarkdownCurrency($1))")
      .replace("lexer(source)", "(globalThis.__renderBudgetInputs?.parse.push(source.length), lexer(source))");
  },
};

test("public Markdown and ToolDetails bound giant source before parsing or highlighting", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom", plugins: [...baselinePlugins(), observeBudgets],
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  // Renderer preference initialization must use fixture-owned storage in SSR.
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => storage.get(String(key)) ?? null,
    setItem: (key, value) => storage.set(String(key), String(value)),
    removeItem: key => storage.delete(String(key)),
    clear: () => storage.clear(),
    key: index => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  } });
  try {
    const { Markdown } = await server.ssrLoadModule("/src/components/Markdown.tsx");
    const { ToolDetailBlocks } = await server.ssrLoadModule("/src/components/ToolDetails.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: {} });
    const render = node => renderToStaticMarkup(h(I18nextProvider, { i18n }, node));
    globalThis.__renderBudgetInputs = { normalize: [], parse: [] };
    for (const source of ["x".repeat(TOTAL + 1), "```js\n" + "x".repeat(TOTAL),
      ("**bold**\n\n").repeat(15000), "$1 ".repeat(40000)]) {
      const html = render(h(Markdown, { source }));
      assert.ok(globalThis.__renderBudgetInputs.normalize.every(length => length <= TOTAL), "raw source is bounded before normalization");
      assert.ok(globalThis.__renderBudgetInputs.parse.every(length => length <= TOTAL), "full-source parser input is bounded");
      assert.ok(html.length < PAGE + 3000, "fallback DOM must contain one page, not the full source");
      assert.match(html, /data-source-start="0"/);
      assert.doesNotMatch(html, /<strong|shiki/);
    }
    const tail = "```js\n" + "x".repeat(PAGE);
    const streaming = render(h(Markdown, { source: tail, animateStreaming: true }));
    assert.ok(streaming.length < PAGE + 3000, "initial unterminated streaming tail is bounded too");
    assert.match(streaming, /large-text-preview/);
    assert.ok(globalThis.__renderBudgetInputs.parse.every(length => length <= PAGE), "oversized live tail never reaches the block lexer");
    for (const highlight of [false, true]) {
      const source = "x".repeat(TOTAL * 2);
      const block = { kind: "code", role: "stdout", text: source, lang: "js", highlight };
      const html = render(h(ToolDetailBlocks, { blocks: [block] }));
      assert.ok(html.length < PAGE + 4000, "tool body must not mount the full source");
      assert.match(html, /large-text-preview/);
      assert.equal(block.text, source, "the copy source must remain complete");
    }
    const normal = render(h(Markdown, { source: "Read **bold** and `code`." }));
    assert.match(normal, /<strong[^>]*>bold<\/strong>/);
    assert.doesNotMatch(normal, /large-text-preview/);
    const code = render(h(ToolDetailBlocks, { blocks: [{ kind: "code", role: "stdout", text: "normal output", lang: "", highlight: false }] }));
    assert.match(code, /normal output<\/pre>/);
    assert.doesNotMatch(code, /large-text-preview/);
  } finally {
    delete globalThis.__renderBudgetInputs;
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete globalThis.localStorage;
    await server.close();
  }
});

const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
test("real components: streaming, reader navigation, replacement, Unicode, copy and search", {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "render-budget-"));
  try {
    const entry = join(directory, "entry.js");
    const fixture = fileURLToPath(new URL("./fixtures/render-content-budget.tsx", import.meta.url)).replaceAll("\\", "/");
    writeFileSync(entry, `import { verifyRenderBudget } from ${JSON.stringify(fixture)};
globalThis.__renderBudgetInputs = { normalize: [], parse: [] };
verifyRenderBudget().then(checks => { document.body.innerHTML = '<pre id="result">' + JSON.stringify({ checks, inputs: globalThis.__renderBudgetInputs }) + '</pre>'; })
.catch(error => { document.body.innerHTML = '<pre id="result">' + JSON.stringify({ error: String(error), stack: error.stack }) + '</pre>'; });`);
    const built = await build({
      root, configFile: false, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [...baselinePlugins(), observeBudgets], define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "RenderBudget", formats: ["iife"] } },
    });
    const output = Array.isArray(built) ? built[0].output : built.output;
    const script = output.find(item => item.type === "chunk").code;
    writeFileSync(join(directory, "fixture.js"), script);
    const page = join(directory, "index.html");
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>');
    const { stdout } = await promisify(execFile)(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(directory, "profile")}`, "--dump-dom", "--virtual-time-budget=10000", page,
    ], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 });
    const match = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
    assert.ok(match, "browser fixture did not complete: " + stdout.slice(-2000));
    const result = JSON.parse(match[1].replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.ok(result.checks.length >= 25, JSON.stringify(result));
    assert.ok(result.inputs.normalize.length > 0 && result.inputs.normalize.every(length => length <= TOTAL), "normalization inputs stay within the full raw-source budget");
    assert.ok(result.inputs.parse.length > 0 && result.inputs.parse.every(length => length <= PAGE), "incremental tail parser inputs stay within their budget");
    console.log(`Render budget browser assertions: ${result.checks.length}`);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
