import { readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * A run row keeps an ellipsized command and outcome beside the caret.
 * Expanded details retain the full command, output, and their copy affordances.
 */

const transcript = await readTranscriptSource();
const styles = await readFile(
  new URL("../../../packages/chat-ui/src/messages.css", import.meta.url),
  "utf8",
);
const readabilityStyles = await readFile(
  new URL("../../../packages/chat-ui/src/readability.css", import.meta.url),
  "utf8",
);
const details = await readFile(
  new URL("../src/components/ToolDetails.tsx", import.meta.url),
  "utf8",
);

const zhCnCatalog = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);

test("Chinese tool labels distinguish completed and running actions", () => {
  for (const label of ["已读取文件", "已列出文件", "已搜索内容", "已写入文件", "已编辑文件", "已运行命令", "已获取内容", "已委派子智能体", "已调用工具"]) {
    assert.match(zhCnCatalog, new RegExp(`tool[^:]+: "${label}"`));
  }
  for (const label of ["正在阅读文件", "正在列出文件", "正在搜索内容", "正在写入文件", "正在编辑文件", "正在运行命令", "正在获取", "正在委派", "正在调用"]) {
    assert.match(zhCnCatalog, new RegExp(`tool[^:]+: "${label}"`));
  }
});
test("run and script rows outside the topology share the three-control head", () => {
  assert.match(
    transcript,
    /const runHead = \(action === "run" \|\| action === "script"\) && variant !== "topology"/,
  );
  assert.match(transcript, /runHead \? " is-run" : ""/);
  assert.match(styles, /\.tool-row-head\.is-run \{[^}]*display: flex/);
});

test("collapsed run heads leave command copying to expanded details", () => {
  assert.doesNotMatch(transcript, /ToolCommandCopy/);
  assert.match(transcript, /runHead && command \? \(/);
  assert.match(details, /className=\{cx\("tool-row-copy"/);
  assert.match(details, /onClick=\{\(\) => run\(copy\)\}/);
});

test("the caret remains the only secondary control in the collapsed head", () => {
  assert.match(transcript, /className="tool-row-caret is-toggle"/);
  assert.match(transcript, /aria-hidden="true"\r?\n\s+tabIndex=\{-1\}/);
  // Its reveal rule followed it out of the header.
  assert.match(styles, /\.tool-row-header:focus-visible ~ \.tool-row-caret,/);
  assert.match(styles, /\.tool-row-caret\.is-toggle \{[^}]*width: 20px/);
});

test("a run row states what the command did, not what the call did", () => {
  assert.match(transcript, /className=\{`tool-row-state \$\{statusTone\}`\}/);
  // The outcome comes from the shell's exit code first (D227), so a command
  // that exits 1 inside a call that came back fine still reads as failed.
  assert.match(transcript, /const run = action === "run" \? runOutcome\(message\) : null/);
  assert.match(transcript, /run === "running" \|\| \(!run && status === "running"\)\s*\?\s*"is-running"/);
  assert.match(transcript, /: "is-done"/);
  assert.match(styles, /\.tool-row-state-dot \{\s*display: inline-block;[\s\S]*?color: var\(--ds-text-muted\)/);
  // A row with nothing to claim says nothing rather than claiming success, and
  // hands the announcement back to the hidden live region.
  assert.match(transcript, /\{runHead && \(chips.length > 0 \|\| statusLabel\) \? \(/);
  assert.match(transcript, /\{runHead && statusLabel \? null : \(\s*<span className="sr-only" role="status"/);
  assert.doesNotMatch(styles, /tool-row-state-pulse/);
});

test("run outcome labels use the compact transcript font size", () => {
  const block = styles.match(/^\.tool-row-state \{([^}]*)\}/m)?.[1] ?? "";
  assert.match(block, /font-size: var\(--text-sm\);/);
  assert.match(block, /line-height: var\(--leading-compact-plus\);/);
});

test("run action labels use the regular transcript prose weight", () => {
  const block = readabilityStyles.match(/^\.thread-content \.tool-row-name \{([^}]*)\}/m)?.[1] ?? "";
  assert.match(block, /font-weight: var\(--font-weight-normal\);/);
});

test("failed run status stays at the far right after exit-code chips", () => {
  const outcome = styles.match(/^\.tool-row-outcome \{([^}]*)\}/m)?.[1] ?? "";
  assert.match(outcome, /justify-content: flex-end;/);
  assert.match(transcript, /<ToolChips chips=\{chips\} \/>[\s\S]*?className=\{`tool-row-state \$\{statusTone\}`\}/);
  assert.match(styles, /\.tool-row-outcome > \.tool-row-chips \{ order: 1; \}/);
  assert.match(styles, /\.tool-row-outcome > \.tool-row-state \{ order: 2; margin-left: 0; padding-left: 0; \}/);
});

test("shell output stays unframed while script details retain their headings", () => {
  assert.match(transcript, /<ToolDetailBlocks blocks=\{blocks\} plain=\{runHead && action !== "script"\} streaming=\{status === "running" && !failed\} \/>/);
  // No heading, no frame — but the channel keeps a name, so stderr is not told
  // apart by its tint alone.
  assert.match(details, /plain \? \(\s*\/\/[\s\S]*?<span className="sr-only">\{label\}<\/span>/);
  assert.match(details, /\) : \(\s*<BlockHead label=\{label\} copy=\{blockCopyText\(block\)\} \/>/);
  assert.match(
    styles,
    /\.tool-block\.is-plain \.tool-row-content \{[\s\S]*?border: 0;[\s\S]*?background: transparent;[\s\S]*?padding: 0 12px;/,
  );
  // The cap survives the frame: a long build must not bury the transcript.
  assert.match(styles, /\.tool-row-content \{\s*max-height: 260px/);
});

test("the head fill covers the controls it now holds", () => {
  // The header owns the whole run row, but the row stays unboxed so it does
  // not introduce the outer blue block used by the old transcript treatment.
  assert.match(
    styles,
    /\.tool-row-head\.is-run \.tool-row-header:hover \{\s*background: transparent;/,
  );
  assert.match(
    styles,
    /\.tool-row-head\.is-run:has\(\.tool-row-header:not\(:disabled\)\):hover \{\s*background: transparent;/,
  );
});

test("long run commands shrink through the prose column without clipping controls", () => {
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = styles.match(new RegExp(`^${escaped} \\{([^}]*)\\}`, "m"))?.[1];
    assert.ok(body, selector);
    return body;
  };
  for (const selector of [".tool-row", ".tool-row-header", ".tool-activity-group"]) {
    assert.match(rule(selector), /min-width: 0;/);
    assert.match(rule(selector), /width: 100%;/);
    assert.match(rule(selector), /max-width: 100%;/);
    assert.doesNotMatch(rule(selector), /overflow:\s*hidden/);
  }
  assert.match(
    rule(".tool-row-head.is-run"),
    /box-sizing: border-box;[\s\S]*?max-width: min\(\s*calc\(100% \+ 4px\),\s*calc\(var\(--chat-prose-max-width, 720px\) \+ 4px\)\s*\);/,
  );
  assert.match(rule(".tool-row-head.is-run .tool-row-header"), /width: 0;/);
  assert.match(rule(".tool-row-head.is-run .tool-row-header"), /flex: 1 1 0%;/);
  for (const selector of [".tool-row-summary", ".tool-activity-preview"]) {
    assert.match(rule(selector), /overflow: hidden;/);
    assert.match(rule(selector), /text-overflow: ellipsis;/);
    assert.match(rule(selector), /white-space: nowrap;/);
  }
  for (const selector of [".tool-row-icon", ".tool-row-state", ".tool-row-head-copy", ".tool-row-caret"]) {
    assert.match(rule(selector), /flex: none;/);
  }
  assert.match(rule(".tool-row-content"), /max-width: 100%;/);
  assert.match(rule(".tool-row-content"), /overflow: auto;/);
  assert.match(transcript, /runHead\s*\?\s*command\s*:\s*argSummary/);
  assert.match(transcript, /runHead && command \? \(\s*<ToolDetailBlocks blocks=\{\[\{\s*kind: "code", role: action === "script" \? "input" : "command", text: command, lang: action === "script" \? "javascript" : "bash", highlight: false,/);
});

test("real running Bash/PowerShell markup preserves long commands and fixed controls", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { TranscriptSearchContext } = await server.ssrLoadModule("/src/lib/transcript-search-context.ts");
    const revealGroup = (props) => createElement(TranscriptSearchContext.Provider, {
      value: { messageId: "long-command", requestId: 1 },
    }, createElement(ActivityGroup, props));
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (component, props) => renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(component, props)),
    );
    for (const command of [
      `Set-Location D:\\项目; ${"Write-Output long-argument; ".repeat(100)}\r\nWrite-Output END`,
      `printf ${"x".repeat(4096)}\n# END`,
    ]) {
      for (const toolStatus of ["running", "success", "error"]) {
        const message = { id: "long-command", role: "tool", content: "", toolName: "Bash",
          toolStatus, toolArgs: { command }, createdAt: "2026-09-13T00:00:00.000Z" };
        for (const html of [
          render(ToolRow, { message }),
          render(revealGroup, { items: [{ kind: "tool", message }], isActive: true }),
          render(revealGroup, { items: [{ kind: "tool", message }], isActive: true, embedded: true }),
        ]) {
          const expectedActionLabel = toolStatus === "running" ? "Running" : "Ran";
          assert.match(html, new RegExp(`<span class="tool-row-name[^\\"]*">${expectedActionLabel}<\\/span>`));
          if (toolStatus === "running") assert.doesNotMatch(html, /class="tool-row-name running"/);
          assert.match(html, /class="tool-row-state is-(?:running|done|error)" role="status"/);
          assert.match(html, /class="tool-row-caret is-toggle"/);
          assert.ok(html.indexOf('class="tool-row-outcome"') > html.indexOf('class="tool-row-caret is-toggle"'));
          assert.ok(html.indexOf('class="tool-row-outcome"') > html.indexOf('class="tool-row-caret is-toggle"'));
          assert.match(html, /aria-describedby="[^"]+-outcome"/);
          assert.doesNotMatch(html, /class="tool-row-body"/);
          assert.equal(message.toolArgs.command, command);
        }
      }
    }
  } finally {
    await server.close();
  }
});

test("a tool row's counts are two pinned columns, so the digits line up", () => {
  // Same treatment as the review change row, for the same reason: the tool rows
  // of one turn are read as a list, and the add digits were drifting up to
  // 42.82px between rows depending on the width of the delete next to them.
  const at = styles.indexOf(".tool-row-diff-counts.diff-counts {");
  assert.ok(at >= 0, "expected a .tool-row-diff-counts.diff-counts rule");
  const block = styles.slice(at, styles.indexOf("}", at));
  assert.match(block, /display: grid;/);
  assert.match(block, /grid-template-columns: max-content max-content;/);

  // Both classes, because messages.css is imported before work-panel.css: a
  // single class would lose the `display` tie to `.diff-counts`.
  const base = styles.match(/\n\.tool-row-diff-counts \{[^}]*\}/)?.[0];
  assert.ok(base, "the base rule stays single-class");
  assert.doesNotMatch(base, /display: grid/);

  for (const [side, column] of [["add", 1], ["del", 2]]) {
    const ruleAt = styles.indexOf(`.tool-row-diff-counts.diff-counts > .diff-count-${side} {`);
    assert.ok(ruleAt >= 0, `expected a pinned .diff-count-${side} rule`);
    const rule = styles.slice(ruleAt, styles.indexOf("}", ruleAt));
    assert.match(rule, new RegExp(`grid-column: ${column};`));
    assert.match(rule, /text-align: right;/);
    // The same capsule the composer draws, so one write signal reads the same
    // in the header, the popover and the tool rows.
    assert.match(rule, new RegExp(`background: var\\(--ds-diff-${side}-bg\\);`));
  }

  // Horizontal padding only: the capsule must not change the row's height.
  const shapeAt = styles.indexOf(".tool-row-diff-counts.diff-counts > span {");
  assert.ok(shapeAt >= 0, "expected a capsule shape rule for the tool row counts");
  const shape = styles.slice(shapeAt, styles.indexOf("}", shapeAt));
  assert.match(shape, /padding: 0 6px;/);
  assert.match(shape, /border-radius: var\(--radius-full\);/);
  assert.doesNotMatch(shape, /padding: \d+px \d+px;/);
});

test("only running tool rows render the argument caret or live output ticker", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (message) => renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(ToolRow, { message })),
    );
    const running = {
      id: "call-live",
      role: "tool",
      content: "",
      toolCallId: "call-live",
      toolName: "Bash",
      toolArgs: { command: "pnpm test" },
      createdAt: "2026-09-13T00:00:00.000Z",
    };

    // Arguments still being generated: only the caret, never a fake output ticker.
    const generating = render({
      ...running,
      toolStatus: "running",
      toolArgsStreaming: true,
      toolResult: { details: { output: "stale" } },
    });
    assert.match(generating, /class="tool-row[^"]* is-generating/);
    assert.match(generating, /class="tool-row-stream-caret"/);
    assert.doesNotMatch(generating, /tool-row-ticker/);

    // Running with streamed output: a live ticker shows the count and last line.
    const streaming = render({
      ...running,
      toolStatus: "running",
      toolResult: { details: { output: "ok\nfinal line" } },
    });
    assert.doesNotMatch(streaming, /is-generating/);
    assert.doesNotMatch(streaming, /tool-row-stream-caret/);
    assert.match(streaming, /class="tool-row-ticker live" aria-hidden="true">13 chars · final line<\/span>/);

    // Settled rows keep a static summary only.
    for (const toolStatus of ["success", "error"]) {
      const completed = render({
        ...running,
        toolStatus,
        status: "complete",
        toolResult: { details: { output: "ok\nfinal line" } },
      });
      assert.doesNotMatch(completed, /tool-row-ticker/);
      assert.doesNotMatch(completed, /tool-row-stream-caret/);
      assert.doesNotMatch(completed, /is-generating/);
    }
  } finally {
    await server.close();
  }
});
