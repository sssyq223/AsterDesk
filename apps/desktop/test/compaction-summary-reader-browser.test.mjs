import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import "./helpers/test-env.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../..");
const desktopRoot = path.join(repoRoot, "apps/desktop");
const desktopRequire = createRequire(path.join(desktopRoot, "package.json"));
const edgePath = process.env.ASTERDESK_TEST_EDGE_PATH
  || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const readerPath = path.join(desktopRoot, "src/features/chat/transcript/CompactionSummaryReader.tsx");

// Synthetic input only: duplicate/non-ASCII headings, unsafe markup, and genuinely wide blocks.
const longCell = "wide-cell-".repeat(70);
const taskRefs = Array.from({ length: 24 }, (_, i) => `\`session.appendMessage${i}\``).join("、");
const initialSource = [
  "# Overview", "", "A **rendered** summary with `inline code`.", "",
  "## Repeated", "", "First occurrence.", "",
  "### Deep detail", "", "Nested material.", "",
  `- [x] **任务结果**：检查 \`summary\`、${taskRefs} 和 \`${"longIdentifier".repeat(15)}\`。`,
  "  - [ ] **Follow up** with `session.beginTurn`.", "",
  "Separate list.", "",
  "- [ ] **Pending** with `inline code`.", "",
  "  A second paragraph.", "",
  "## Repeated", "", "Second occurrence.", "",
  "#### Unicode 中文", "", "A non-ASCII heading.", "",
  "```text", "long-code-".repeat(100), "```", "",
  "| Column A | Column B | Column C |", "| --- | --- | --- |",
  `| ${longCell} | ${longCell} | ${longCell} |`, "",
  '<script>window.__summaryUnsafe = true</script>', "",
  '<iframe src="javascript:window.__summaryUnsafe = true"></iframe>', "",
  '<div onclick="window.__summaryUnsafe = true">Unsafe HTML remains literal in source mode</div>', "",
].join("\n");

async function runEdge(url, fixtureRoot, width) {
  const profileDir = await mkdtemp(path.join(fixtureRoot, `edge-${width}-`));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(edgePath, [
        "--headless=new", "--disable-gpu", "--disable-extensions",
        "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
        `--user-data-dir=${profileDir}`, `--window-size=${width},1000`,
        "--virtual-time-budget=20000", "--dump-dom", url,
      ], { windowsHide: true, env: process.env });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Edge timed out at width ${width}\n${stderr}`));
      }, 45_000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (data) => { stdout += data; });
      child.stderr.on("data", (data) => { stderr += data; });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(`Edge exited ${code}\n${stderr}\n${stdout}`));
      });
    });
  } finally {
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function fixtureSource() {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { CompactionSummaryReader } from ${JSON.stringify(readerPath.replaceAll("\\", "/"))};
import ${JSON.stringify(path.join(desktopRoot, "src/styles/tokens.css").replaceAll("\\", "/"))};
import ${JSON.stringify(path.join(repoRoot, "packages/chat-ui/src/prose.css").replaceAll("\\", "/"))};
import ${JSON.stringify(path.join(repoRoot, "packages/chat-ui/src/messages.css").replaceAll("\\", "/"))};
import ${JSON.stringify(path.join(desktopRoot, "src/styles/markdown-table.css").replaceAll("\\", "/"))};

const initialSource = ${JSON.stringify(initialSource)};
const replacementSource = ${JSON.stringify("# Replacement\n\n## Updated section\n\nChanged **summary**.\n")};
const plainSource = ${JSON.stringify("No headings here.\n\nJust **plain content**.\n")};
let replaceSource;
function App() {
  const [source, setSource] = useState(initialSource);
  replaceSource = setSource;
  return <I18nextProvider i18n={i18next}>
    <div className="transcript-compaction-dialog-backdrop"><div role="dialog" aria-label="Compaction summary" className="transcript-compaction-dialog">
      <div className="transcript-compaction-dialog-summary"><CompactionSummaryReader source={source} /></div>
    </div></div>
  </I18nextProvider>;
}
const failures = [];
const checks = [];
function check(condition, message) {
  if (!condition) throw new Error(message);
  checks.push(message);
}
// Headless dump-dom virtual time does not reliably advance animation frames.
function frame() { return new Promise((resolve) => setTimeout(resolve, 0)); }
async function settle() { await frame(); await frame(); }
async function until(predicate, message) {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message);
}
const one = (selector) => document.querySelector(selector);
const all = (selector) => Array.from(document.querySelectorAll(selector));
const headings = () => all(".compaction-reader-content :is(h1,h2,h3,h4,h5,h6)");
const entries = () => all(".compaction-reader-outline button");
function modeButton(label) {
  return all(".compaction-reader-toolbar button").find((button) => button.textContent === label);
}
async function mode(label) {
  const button = modeButton(label);
  check(Boolean(button), label + " toolbar button exists");
  button.click();
  await until(() => button.getAttribute("aria-pressed") === "true", label + " did not become selected");
  await settle();
  check(modeButton(label === "Read" ? "Source" : "Read").getAttribute("aria-pressed") === "false", "only one mode is selected");
}
function noUnsafeElements() {
  check(!window.__summaryUnsafe, "unsafe HTML never executes");
  check(!one(".compaction-reader script, .compaction-reader iframe, .compaction-reader [onclick], .compaction-reader [onerror]"), "unsafe HTML tags and handlers are not mounted");
}
function assertOutline(expected) {
  const actualHeadings = headings();
  const buttons = entries();
  check(JSON.stringify(actualHeadings.map((heading) => heading.textContent)) === JSON.stringify(expected), "real Markdown renders expected headings");
  check(JSON.stringify(buttons.map((button) => button.textContent)) === JSON.stringify(expected), "directory matches rendered headings in order");
  check(new Set(actualHeadings.map((heading) => heading.id)).size === expected.length && actualHeadings.every((heading) => heading.id), "heading targets are unique, including duplicate labels");
  check(JSON.stringify(buttons.map((button) => button.dataset.level)) === JSON.stringify(actualHeadings.map((heading) => heading.tagName.slice(1))), "directory retains heading levels");
}
function assertLayout(narrow) {
  const dialog = one(".transcript-compaction-dialog");
  const content = one(".compaction-reader-content");
  const outline = one(".compaction-reader-outline");
  const body = one(".compaction-reader-layout");
  const rect = dialog.getBoundingClientRect();
  check(rect.width <= innerWidth + 1, "dialog stays within viewport");
  const tasks = all(".compaction-reader-content .task-list-item");
  check(tasks.length === 3, "render tight, nested and multi-paragraph tasks");
  for (const task of tasks) {
    const box = task.querySelector("input").getBoundingClientRect();
    const label = task.querySelector("strong").getBoundingClientRect();
    const code = task.querySelector("code").getBoundingClientRect();
    check(box.right <= label.left && box.top < label.bottom && box.bottom > label.top,
      "checkbox sits beside the first line of its task");
    check(label.height <= parseFloat(getComputedStyle(task).lineHeight) + 1 && code.top < label.bottom,
      "short task labels and inline code share a line instead of collapsing into columns");
  }
  check(tasks[1].getBoundingClientRect().top > tasks[0].querySelector("code").getBoundingClientRect().bottom,
    "nested task starts below the wrapped parent text");
  check(dialog.scrollWidth <= dialog.clientWidth + 1, "long blocks do not widen dialog");
  check(content.scrollWidth <= content.clientWidth + 1, "long blocks do not widen reading content");
  check(["auto", "scroll"].includes(getComputedStyle(content).overflowY), "reading content owns vertical scrolling");
  if (narrow) {
    check(getComputedStyle(body).flexDirection === "column", "narrow reader has one column");
    check(content.getBoundingClientRect().top >= outline.getBoundingClientRect().bottom - 1, "narrow outline stacks above content");
  } else {
    check(rect.width >= 1050 && rect.width <= 1201, "wide dialog uses product wide-reader width");
    check(outline.getBoundingClientRect().right <= content.getBoundingClientRect().left + 1, "wide outline sits beside reading content");
  }
  const pre = one(".compaction-reader-content pre");
  const table = one(".compaction-reader-content .table-wrap");
  check(pre.scrollWidth > pre.clientWidth && ["auto", "scroll"].includes(getComputedStyle(pre).overflowX), "long code scrolls horizontally");
  check(table.scrollWidth > table.clientWidth && ["auto", "scroll"].includes(getComputedStyle(table).overflowX), "wide table scrolls horizontally");
  for (const [block, label] of [[pre, "code"], [table, "table"]]) {
    block.scrollLeft = 100;
    check(block.scrollLeft > 0, label + " accepts horizontal scrolling");
  }
}
async function run() {
  await i18next.use(initReactI18next).init({
    lng: "en", fallbackLng: "en", interpolation: { escapeValue: false },
    resources: { en: { translation: { chat: {
      compactionView: "Summary view", compactionRead: "Read",
      compactionSource: "Source", compactionContents: "Contents",
    } } } },
  });
  createRoot(document.getElementById("root")).render(<App />);
  await until(() => entries().length === 5, "initial directory was not populated");
  const expected = ["Overview", "Repeated", "Deep detail", "Repeated", "Unicode 中文"];
  assertOutline(expected);
  check(modeButton("Read").getAttribute("aria-pressed") === "true", "reading is the initial mode");
  check(one(".compaction-reader-content strong")?.textContent === "rendered", "real Markdown renders emphasis");
  check(Boolean(one(".compaction-reader-content table")), "real Markdown renders GFM table");
  noUnsafeElements();
  await settle();
  assertLayout(innerWidth < 900);
  for (let index = 0; index < entries().length; index++) {
    entries()[index].click();
    await settle();
    check(document.activeElement === headings()[index], "directory entry " + index + " focuses its own heading");
    check(headings()[index].getAttribute("tabindex") === "-1", "jump target supports programmatic focus");
    const target = headings()[index].getBoundingClientRect();
    const content = one(".compaction-reader-content").getBoundingClientRect();
    check(target.top >= content.top - 2 && target.top < content.bottom, "directory jump reveals heading " + index);
  }
  await mode("Source");
  check(one(".compaction-reader-source")?.tagName === "PRE", "source is a preformatted block");
  check(one(".compaction-reader-source").textContent === initialSource, "raw source round-trips every character and trailing newline");
  check(!one(".compaction-reader-outline"), "source mode hides the directory");
  noUnsafeElements();
  const raw = one(".compaction-reader-source");
  check(raw.getBoundingClientRect().width <= one(".compaction-reader-content").clientWidth + 1, "raw source stays within its scroll container");
  await mode("Read");
  await until(() => entries().length === 5, "directory did not return after source mode");
  assertOutline(expected);
  entries()[3].click();
  await settle();
  check(document.activeElement === headings()[3], "recreated duplicate heading retains correct jump target");
  replaceSource(replacementSource);
  await until(() => entries()[0]?.textContent === "Replacement", "source update did not refresh directory");
  assertOutline(["Replacement", "Updated section"]);
  check(!one(".compaction-reader-content").textContent.includes("Overview"), "source update removes old reading content");
  await mode("Source");
  check(one(".compaction-reader-source").textContent === replacementSource, "source mode shows changed source exactly");
  replaceSource(initialSource);
  await until(() => one(".compaction-reader-source")?.textContent === initialSource, "source mode did not react to source update");
  await mode("Read");
  await until(() => entries().length === 5, "updated raw source did not recreate headings");
  assertOutline(expected);
  replaceSource(plainSource);
  await until(() => one(".compaction-reader-content strong")?.textContent === "plain content" && entries().length === 0, "no-heading source did not clear the directory");
  check(!one(".compaction-reader-outline"), "no-heading content hides the directory");
  check(entries().length === 0 && headings().length === 0, "no-heading update clears stale directory and targets");
  check(one(".compaction-reader-content strong")?.textContent === "plain content", "no-heading Markdown still renders");
  await mode("Source");
  check(one(".compaction-reader-source").textContent === plainSource, "no-heading source remains exact");
  await mode("Read");
  check(entries().length === 0 && !one(".compaction-reader-outline"), "no-heading mode round-trip stays empty");
}
window.addEventListener("error", (event) => failures.push(String(event.error?.stack || event.message)));
window.addEventListener("unhandledrejection", (event) => failures.push(String(event.reason?.stack || event.reason)));
run().catch((error) => failures.push(error.stack || String(error))).finally(() => {
  const result = document.createElement("pre");
  result.id = "compaction-reader-result";
  result.textContent = JSON.stringify({ failures, checks, width: innerWidth });
  document.body.append(result);
});
`;
}

function decodeHtml(value) {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

test("AssistantTurn passes the complete summary into the real reader", async () => {
  const turn = await readFile(path.join(desktopRoot, "src/features/chat/transcript/AssistantTurn.tsx"), "utf8");
  assert.match(turn, /import\s*\{\s*CompactionSummaryReader\s*\}\s*from\s*["']\.\/CompactionSummaryReader["']/);
  assert.match(turn, /<CompactionSummaryReader\b[^>]*\bsource=\{mark\.summary\}[^>]*\/>/);
});

test("real compaction summary reader: directory, source round-trip, updates, and responsive overflow", {
  skip: existsSync(edgePath) ? false : `Edge is unavailable at ${edgePath}`,
  timeout: 180_000,
}, async () => {
  const scratchRoot = process.env.PI_SCRATCH_DIR;
  assert.ok(scratchRoot, "PI_SCRATCH_DIR is required for isolated browser/build artifacts");
  const fixtureRoot = await mkdtemp(path.join(scratchRoot, "compaction-summary-reader-"));
  let server;
  try {
    const entry = path.join(fixtureRoot, "fixture.jsx");
    await writeFile(entry, fixtureSource(), "utf8");
    const boundaryMocks = {
      "summary-test:api": "export const api = new Proxy({}, { get: (_, key) => () => { throw new Error('Unexpected host access: ' + String(key)); } });",
      "summary-test:app-store": "const state = { sessions: [], projects: [], activeSessionId: null, workspace: null, settings: {} }; export const useAppStore = Object.assign((select) => select(state), { getState: () => state });",
    };
    const outDir = path.join(fixtureRoot, "dist");
    await build({
      configFile: false, root: desktopRoot, logLevel: "warn",
      esbuild: { jsx: "automatic" },
      plugins: [{
        name: "summary-test-external-boundaries",
        resolveId(id) {
          if (/(?:^|\/)lib\/api$/.test(id)) return "summary-test:api";
          if (/(?:^|\/)stores\/app-store$/.test(id)) return "summary-test:app-store";
          return null;
        },
        load(id) { return boundaryMocks[id] ?? null; },
      }],
      resolve: { alias: [
        { find: /^react$/, replacement: desktopRequire.resolve("react") },
        { find: /^react\/jsx-runtime$/, replacement: desktopRequire.resolve("react/jsx-runtime") },
        { find: /^react-dom\/client$/, replacement: desktopRequire.resolve("react-dom/client") },
        { find: /^react-i18next$/, replacement: desktopRequire.resolve("react-i18next") },
        { find: /^i18next$/, replacement: desktopRequire.resolve("i18next") },
        { find: /^@asterdesk\/chat-ui\/markdown$/, replacement: path.join(repoRoot, "packages/chat-ui/src/markdown.tsx") },
        { find: /^@asterdesk\/chat-ui\/streaming-markdown$/, replacement: path.join(repoRoot, "packages/chat-ui/src/streaming-markdown.tsx") },
        ...["tool-display", "transcript", "streaming-cadence"].map((name) => ({
          find: `@asterdesk/chat-ui/${name}`,
          replacement: path.join(repoRoot, `packages/chat-ui/src/${name}`),
        })),
        { find: /^@asterdesk\/shared$/, replacement: path.join(repoRoot, "packages/shared/src/index.ts") },
        { find: /^@asterdesk\/i18n$/, replacement: path.join(repoRoot, "packages/i18n/src/index.ts") },
        { find: "@", replacement: path.join(desktopRoot, "src") },
      ] },
      build: {
        outDir, emptyOutDir: true, minify: false,
        rollupOptions: { input: entry, output: { entryFileNames: "fixture.js", assetFileNames: (asset) => asset.names.some((name) => name.endsWith(".css")) ? "fixture.css" : "assets/[name][extname]", inlineDynamicImports: true } },
      },
    });
    const javascript = await readFile(path.join(outDir, "fixture.js"));
    const css = await readFile(path.join(outDir, "fixture.css"));
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><style>html,body,#root{margin:0;width:100%;height:100%;}*{box-sizing:border-box;}body{font-family:system-ui;display:grid;place-items:center;}#root{display:grid;place-items:center;}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
    server = createServer((request, response) => {
      const assets = { "/": ["text/html", html], "/fixture.js": ["text/javascript", javascript], "/style.css": ["text/css", css] };
      const asset = assets[request.url];
      if (!asset) { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { "content-type": asset[0] });
      response.end(asset[1]);
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const url = `http://127.0.0.1:${server.address().port}/`;
    for (const width of [1440, 640]) {
      const dom = await runEdge(url, fixtureRoot, width);
      const result = dom.match(/<pre id="compaction-reader-result">([\s\S]*?)<\/pre>/);
      assert.ok(result, `Browser did not complete at width ${width}:\n${dom.slice(-12_000)}`);
      const report = JSON.parse(decodeHtml(result[1]));
      assert.deepEqual(report.failures, [], `Browser assertions failed at width ${width} after ${report.checks.length} checks`);
      assert.ok(report.checks.length >= 60, `Browser assertions ended prematurely: ${JSON.stringify(report)}`);
    }
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
