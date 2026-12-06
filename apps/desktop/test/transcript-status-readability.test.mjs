import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

const styles = await readFile(new URL("../../../packages/chat-ui/src/messages.css", import.meta.url), "utf8");
const readabilityStyles = await readFile(new URL("../../../packages/chat-ui/src/readability.css", import.meta.url), "utf8");
const shellStyles = await readFile(new URL("../src/styles/chat-shell.css", import.meta.url), "utf8");
// Exact selector membership: a declaration on an unrelated row cannot satisfy
// these contracts. SSR below checks contents, not browser layout measurements.
function rule(selector, source = styles) {
  const bodies = [...source.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    // A single functional selector may itself contain commas inside :is().
    .filter((match) => match[1].trim() === selector || match[1].split(",").some((part) => part.trim() === selector))
    .map((match) => match[2]);
  assert.ok(bodies.length, selector);
  return bodies.join("\n");
}

test("lifecycle wrapping follows the parent column without changing Bash ellipsis", () => {
  for (const kind of ["is-lifecycle", "is-delegation"]) {
    const head = `.tool-row-head.${kind}`;
    assert.match(rule(head), /min-width: 0;/);
    assert.match(rule(head), /max-width: 100%;/);
    assert.match(rule(`${head} .tool-row-header`), /flex-wrap: wrap;/);
    for (const child of ["name", "agent", "summary"]) {
      const css = rule(`${head} .tool-row-${child}`);
      assert.match(css, /max-width: 100%;/);
      assert.match(css, /white-space: normal;/);
      assert.match(css, /overflow-wrap: anywhere;/);
    }
    assert.match(rule(`${head} .tool-row-summary`), /flex: 1 1 16rem;/);
    assert.match(rule(`${head} .tool-row-summary`), /overflow: visible;/);
    assert.match(rule(`${head} .tool-row-summary`), /text-overflow: clip;/);
  }
  for (const selector of [".tool-row", ".tool-row-header"]) {
    assert.match(rule(selector), /width: 100%;/);
    assert.match(rule(selector), /min-width: 0;/);
    assert.doesNotMatch(rule(selector), /overflow:/);
  }
  assert.match(rule(".tool-row-summary"), /white-space: nowrap;/);
  assert.match(rule(".tool-row-summary"), /text-overflow: ellipsis;/);
  assert.match(rule(".tool-row-head.is-run .tool-row-header"), /flex: 1 1 0%;/);
  for (const selector of [".tool-row-icon", ".tool-row-caret"]) {
    assert.match(rule(selector), /flex: none;/);
  }
  const description = rule(".subagent-topology-node-summary");
  assert.match(description, /white-space: normal;/);
  assert.match(description, /overflow-wrap: anywhere;/);
});

test("run status explanations ellipsize in the single-line band and keep the elapsed clock intact", () => {
  const label = rule(".run-activity-indicator .working-indicator-label");
  assert.match(label, /min-width: 0;/);
  assert.match(label, /white-space: nowrap;/);
  assert.match(label, /overflow: hidden;/);
  assert.match(label, /text-overflow: ellipsis;/);
  assert.doesNotMatch(label, /white-space: normal;|overflow-wrap: anywhere;/);
  assert.match(rule(".run-activity-indicator .working-elapsed"), /flex: none;/);
  assert.match(rule(".run-activity-indicator .working-elapsed"), /white-space: nowrap;/);
  const band = rule(".transcript-runtime-phase > :is(.run-activity-indicator, .planning-state-indicator)", shellStyles);
  assert.match(band, /height: var\(--chat-transcript-line-height, 24\.5px\);/);
  assert.match(band, /overflow: hidden;/);
  const desktopLabel = rule(".transcript-runtime-phase .working-indicator-label", shellStyles);
  assert.match(desktopLabel, /flex: 1 1 auto;/);
  assert.match(desktopLabel, /white-space: nowrap;/);
  assert.match(desktopLabel, /text-overflow: ellipsis;/);
  const inkOverride = rule(".thread-content .run-activity-indicator .working-indicator-label", readabilityStyles);
  assert.match(inkOverride, /color: inherit;/);
  assert.doesNotMatch(inkOverride, /white-space: normal;|overflow-wrap: anywhere;/);
});

test("recorded edit paths and expanded diffs use the normal transcript scale", () => {
  assert.match(rule(".review-change-card-path"), /font-size: var\(--text-base\);/);
  assert.match(rule(".review-change-diff .diff-line-text"), /font-size: var\(--text-base\);/);
  assert.match(rule(".review-change-diff .diff-line-text"), /font-family: var\(--font-mono\);/);
});

test("thinking previews wrap without applying command ellipsis", () => {
  assert.match(rule(".tool-row.thinking > .tool-row-header"), /flex-wrap: wrap;/);
  const summary = rule(".tool-row-thinking-preview");
  assert.match(summary, /white-space: normal;/);
  assert.match(summary, /overflow-wrap: anywhere;/);
  assert.match(summary, /overflow: visible;/);
});

test("the first live thought uses the tool-thinking text metrics", () => {
  const inline = rule(".tool-activity-thinking-inline");
  assert.match(inline, /font-family: var\(--font-sans\);/);
  assert.match(inline, /font-size: var\(--text-base\);/);
  assert.match(inline, /line-height: var\(--chat-reading-leading, var\(--leading-prose\)\);/);
  assert.match(inline, /margin: 7px 0;/);
  assert.match(inline, /padding: 2px 5px;/);
  assert.match(inline, /color: var\(--chat-tool-ink, var\(--ds-tool-meta-ink\)\);/);
  assert.match(
    readabilityStyles,
    /\.tool-activity-thinking-inline,[\s\S]*?\.tool-row-thinking-preview,[\s\S]*?\.thinking-prose/,
  );
  assert.match(readabilityStyles, /color: var\(--chat-tool-ink\);/);
  // Run summaries own a separate metadata ink so a theme can neutralise them
  // without recolouring thinking, which shares the activity ink.
  assert.match(readabilityStyles, /color: var\(--chat-tool-meta-ink\);/);
  const processLabel = readabilityStyles.match(
    /\.thread-content \.turn-process-label\s*\{([\s\S]*?)\}/,
  )?.[1] ?? "";
  assert.match(processLabel, /color: var\(--chat-tool-meta-ink\);/);
  assert.match(processLabel, /font-size: var\(--text-base\);/);
  assert.match(processLabel, /opacity: 1;/);
  const disabledHeader = rule(".turn-process > .tool-activity-header:disabled");
  assert.match(disabledHeader, /opacity: 1;/);
  assert.match(disabledHeader, /color: var\(--chat-tool-meta-ink, var\(--ds-tool-meta-ink\)\);/);
});

test("720/320 parent-column SSR keeps long lifecycle names, descriptions and full status information", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { ThinkingRow } = await server.ssrLoadModule("/src/features/chat/transcript/shared.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { RunActivityIndicator } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const name = `fixer-${"LongUnbrokenAgentName".repeat(30)}-END`;
    const description = `检查状态说明 ${"normal description with spaces ".repeat(20)}${"LongToken".repeat(80)} END`;
    const base = { id: "status-row", role: "tool", content: "", toolStatus: "success",
      createdAt: "2026-09-13T00:00:00.000Z" };
    for (const width of [720, 320]) {
      const render = (component, props) => renderToStaticMarkup(
        createElement(I18nextProvider, { i18n },
          createElement("div", { style: { width, display: "flex", flexDirection: "column", alignItems: "flex-start" } },
            createElement(component, props))),
      );
      for (const toolName of ["TaskWait", "TaskList", "TaskStop"]) {
        for (const toolStatus of ["running", "success", "error"]) {
          const roster = [{ delegationId: "d1", agent: name, status: "completed" }];
          const html = render(ToolRow, { message: { ...base, toolName, toolStatus,
            toolArgs: { delegationIds: ["d1"] },
            toolResult: { details: toolName === "TaskStop" ? { stopped: roster } : { delegations: roster } },
          } });
          assert.ok(html.includes(`width:${width}px`));
          assert.match(html, /class="tool-row-head is-lifecycle"/);
          if (toolName === "TaskList") {
            assert.ok(html.includes(`1 subagent: ${name}`), html);
          } else {
            assert.ok(html.includes(`<span class="tool-row-summary">${name}</span>`));
            assert.match(html, /class="tool-row-agent is-count">1 subagent<\/span>/);
          }
          assert.match(html, /class="tool-row-icon is-subagent"/);
          assert.match(html, /class="tool-row-caret"/);
          assert.match(html, /aria-expanded="false" aria-controls=/);
          assert.doesNotMatch(html, /disabled=""/);
        }
      }
      for (const variant of ["default", "topology"]) {
        const html = render(ToolRow, { variant, message: { ...base, toolName: "Task",
          toolArgs: { agent: name, description },
        } });
        const summaryClass = variant === "topology" ? "subagent-topology-node-summary" : "tool-row-summary";
        assert.ok(html.includes(`<span class="${summaryClass}">${description}</span>`));
      }
      const thinking = { ...base, role: "assistant", thinking: description };
      // The row always renders its text; whether reasoning appears at all is the
      // owning activity group's decision, not this component's.
      useAppStore.getInitialState().settings = { showThinking: false };
      assert.match(render(ThinkingRow, { message: thinking, streaming: false, autoOpen: true }), /prose-chat thinking-prose/);
      useAppStore.getInitialState().settings = { showThinking: true };
      const collapsed = render(ThinkingRow, { message: thinking, streaming: false });
      assert.match(collapsed, /aria-expanded="false"/);
      assert.ok(!collapsed.includes(description));
      const expanded = render(ThinkingRow, { message: thinking, streaming: false, autoOpen: true });
      assert.match(expanded, /class="prose-chat thinking-prose"/);
      assert.ok(expanded.includes(description));
      for (const autoOpen of [false, true]) {
        const phrase = render(ThinkingRow, { message: { ...thinking, thinking: "**Waiting for input**" }, streaming: false, autoOpen });
        assert.equal((phrase.match(/Waiting for input/g) ?? []).length, autoOpen ? 1 : 0);
        assert.doesNotMatch(phrase, /tool-row-thinking-preview/);
      }
      const legacyStartup = render(RunActivityIndicator, { activity: { phase: "starting", since: Date.now() - 4000 } });
      assert.match(legacyStartup, /data-phase="waiting-model"/);
      assert.match(legacyStartup, /Waiting for model/);
      assert.doesNotMatch(legacyStartup, /Starting/);
      const waiting = render(RunActivityIndicator, { activity: {
        phase: "waiting-subagents", since: Date.now(), subagentCount: 1,
        agents: [{ name, lastPhase: "waiting-model" }],
      } });
      assert.ok(waiting.includes(name));
      assert.match(waiting, /role="status" aria-live="polite"/);
      assert.match(waiting, /class="working-elapsed"/);
      const retry = render(RunActivityIndicator, { activity: {
        phase: "retrying", since: Date.now(), attempt: 2, retryDelayMs: 5000,
        error: { code: "provider_error", message: description },
      } });
      const retryLabel = retry.match(/<span class="working-indicator-label">([^<]*)<\/span>/)?.[1];
      assert.ok(retryLabel?.includes(description), "full retry reason is visible, not tooltip-only");
    }
  } finally {
    await server.close();
  }
});

test("result chips reach the local content edge with no trailing control or 8px deficit", () => {
  const header = rule(".tool-row-head.is-result .tool-row-header");
  assert.match(header, /box-sizing: border-box;/);
  assert.match(header, /width: calc\(100% \+ 8px\);/);
  assert.match(header, /max-width: calc\(100% \+ 8px\);/);
  assert.match(rule(".tool-row-header"), /margin: 0 -4px;/);
  assert.match(rule(".tool-row-header"), /padding: 2px 4px;/);
  assert.match(rule(".tool-row-head.is-result .tool-row-chips"), /margin-left: auto;/);
  assert.match(rule(".tool-row-chips"), /flex: none;/);
  assert.match(rule(".tool-chip"), /white-space: nowrap;/);
  assert.match(rule(".tool-row-summary"), /flex: 1;/);
  assert.match(rule(".tool-row-summary"), /min-width: 0;/);
  assert.match(rule(".tool-row-summary"), /overflow: hidden;/);
  assert.match(rule(".tool-row-summary"), /text-overflow: ellipsis;/);
  assert.match(rule(".tool-row-caret"), /flex: none;/);
  assert.doesNotMatch(rule(".tool-row-caret"), /position: absolute/);
  // The containing column is capped, not the chips. Left-only nesting keeps
  // the same right edge; the collapse scroller cancels its right padding.
  assert.match(rule(".message-row.assistant > .message-col"), /width: min\(100%, var\(--chat-prose-max-width, 720px\)\);/);
  for (const selector of [".tool-row", ".tool-activity-group", ".turn-process"]) {
    assert.match(rule(selector), /width: 100%;/);
    assert.match(rule(selector), /min-width: 0;/);
  }
  assert.match(rule(".tool-activity-body"), /margin: 3px 0 6px 7px;/);
  assert.match(rule(".tool-activity-body"), /padding: 2px 0 2px 12px;/);
  assert.match(rule(".tool-activity-collapse"), /transition: grid-template-rows 0\.18s ease, opacity 0\.14s ease;/);
  assert.match(rule(".tool-activity-collapse-inner"), /padding-right: 8px;/);
  assert.match(rule(".tool-activity-collapse-inner"), /margin-right: -8px;/);
  assert.match(rule(".tool-activity-collapse-inner"), /display: flex;/);
  assert.match(rule(".tool-activity-collapse-inner"), /gap: 6px;/);
  assert.match(rule(".turn-process-body"), /padding: 0;/);
  // Algebraic contract, NOT a browser measurement: at both column widths,
  // nested left insets must not move the header's rightmost content pixel.
  for (const columnWidth of [320, 720]) {
    for (const inset of [0, 19, 18, 37]) {
      const localWidth = columnWidth - inset;
      assert.equal(inset - 4 + (localWidth + 8) - 4, columnWidth);
    }
  }
});

test("Read/Grep/Glob SSR puts visible result chips last inside the operable disclosure", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { TurnProcess } = await server.ssrLoadModule("/src/features/chat/transcript/TurnProcess.tsx");
    const { TranscriptSearchContext } = await server.ssrLoadModule("/src/lib/transcript-search-context.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    for (const width of [320, 720]) {
      for (const summary of ["x", "long-path-or-query/".repeat(100), ""]) {
        for (const toolName of ["Read", "Grep", "Glob"]) {
          for (const toolStatus of ["success", "running", "error", "denied"]) {
            const message = { id: "result-edge", role: "tool", content: "", toolName, toolStatus,
              createdAt: "2026-09-13T00:00:00.000Z",
              toolArgs: toolName === "Read" ? { path: summary } : { pattern: summary },
              toolResult: { details: toolName === "Read"
                ? { offset: 350, lineCount: 26, content: "result" }
                : { count: 1, matches: ["result"] } },
            };
            const items = [{ kind: "tool", message }];
            const parts = [{ kind: "activity", items }];
            const group = (embedded) => createElement(TranscriptSearchContext.Provider, {
              value: { messageId: message.id, requestId: 1 },
            }, createElement(ActivityGroup, { items, isActive: true, embedded }));
            for (const child of [createElement(ToolRow, { message }), group(false),
              createElement(TurnProcess, { processParts: parts, turnParts: parts,
                isActive: true, turnKey: "result-edge" },
              () => createElement("div", { className: "turn-process-step" }, group(true))),
            ]) {
              const html = renderToStaticMarkup(createElement(I18nextProvider, { i18n },
                createElement("div", { className: "message-row assistant" },
                  createElement("div", { className: "message-col", style: { width } }, child))));
              assert.match(html, /class="tool-row-head is-result"/);
              const header = html.match(/<button[^>]*class="tool-row-header"[\s\S]*?<\/button>/)?.[0];
              assert.ok(header);
              assert.match(header, /aria-expanded="false" aria-controls=/);
              assert.doesNotMatch(header, /disabled=""/);
              assert.equal((header.match(/class="tool-row-chips"/g) ?? []).length, 1);
              assert.match(header, /class="tool-row-caret"/);
              assert.ok(header.indexOf('class="tool-row-caret"') < header.indexOf('class="tool-row-chips"'));
              assert.match(header, /<span class="tool-row-chips"><span class="tool-chip">[^<]+<\/span><\/span><\/button>$/);
              assert.ok(header.includes(toolName === "Read" ? "26, L351-L376" : toolName === "Glob" ? "1 file" : "1 match"));
              if (toolStatus === "running") assert.match(header, /class="tool-spinner"/);
              if (toolStatus === "error") assert.match(header, /class="tool-row-status error"/);
            }
          }
        }
      }
    }
  } finally { await server.close(); }
});

test("embedded ordinary-tool activity claims the flex-start prose column, not its intrinsic payload width", () => {
  const activity = rule(".tool-activity-group");
  assert.match(activity, /(?:^|\s)width: 100%;/);
  assert.match(activity, /min-width: 0;/);
  assert.match(activity, /max-width: 100%;/);
  assert.doesNotMatch(activity, /vw|--chat-prose-max-width|overflow:|position:/);
  assert.match(rule(".message-row.assistant > .message-col"), /align-items: flex-start;/);
  // Collapsible process batches own the local column, never the viewport.
  for (const selector of [".turn-process", ".tool-activity-group", ".tool-row"]) {
    assert.match(rule(selector), /(?:^|\s)width: 100%;/);
    assert.match(rule(selector), /min-width: 0;/);
  }
});

test("ordinary expanded sections and every payload surface fill the local border box", async () => {
  const body = ".tool-row:not(.thinking):not(.subagent-topology-node) > .tool-row-body";
  const surfaces = ":is(.tool-row-content, .tool-file-list, .tool-match-list, .tool-fields, .tool-diff, .tool-note)";
  // Match the complete selector list, including :is() commas, rather than
  // accepting a width declaration on an unrelated element.
  const selector = `${body},\n${body} > .tool-block,\n${body} > .tool-block > ${surfaces}`;
  const start = styles.indexOf(`${selector} {`);
  assert.notEqual(start, -1);
  const declarations = styles.slice(start + selector.length, styles.indexOf("}", start));
  for (const declaration of ["box-sizing: border-box;", "width: 100%;", "min-width: 0;", "max-width: 100%;"]) {
    assert.ok(declarations.includes(declaration), declaration);
  }
  assert.doesNotMatch(declarations, /vw|position:|overflow:|margin:/);
  assert.match(rule(body), /margin-left: 0;/);
  assert.match(rule(body), /padding-left: 0;/);
  for (const selector of [".tool-row-content", ".tool-file-list", ".tool-match-list", ".tool-fields"]) {
    assert.match(rule(selector), /overflow: auto;/);
    assert.match(rule(selector), /max-height: 260px;/);
  }
  assert.match(rule(".tool-row-content"), /white-space: pre-wrap;/);
  assert.match(rule(".tool-row-content"), /word-break: break-word;/);
  for (const selector of [".tool-match-line-text", ".tool-field-value", ".tool-note-text"]) {
    assert.match(rule(selector), /min-width: 0;/);
    assert.match(rule(selector), /overflow-wrap: anywhere;/);
  }
  const diffStyles = await readFile(new URL("../src/styles/work-panel.css", import.meta.url), "utf8");
  assert.match(diffStyles, /\.diff-line-text\s*\{[^}]*min-width: 0;[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;/);
  assert.match(rule(".subagent-run"), /margin: 2px 0 8px 24px;/);
  assert.match(rule(".subagent-run"), /min-width: 0;/);
});

test("real embedded activity and ToolDetailBlocks keep the DOM targeted by the width contract", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { ToolDetailBlocks } = await server.ssrLoadModule("/src/components/ToolDetails.tsx");
    const { TranscriptSearchContext } = await server.ssrLoadModule("/src/lib/transcript-search-context.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (child) => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, child));
    for (const text of ["x", "long-unbroken-token".repeat(150)]) {
      for (const toolName of ["Read", "Grep", "Glob", "Bash", "Edit"]) {
        const message = { id: "width", role: "tool", content: "", toolStatus: "success", toolName,
          toolArgs: { path: text, pattern: text, command: text }, toolResult: { details: { content: text } } };
        const html = render(createElement("div", { className: "message-col" },
          createElement(TranscriptSearchContext.Provider, { value: { messageId: message.id, requestId: 1 } },
            createElement(ActivityGroup, { embedded: true, isActive: true, items: [{ kind: "tool", message }] }))));
        // Ordinary embedded tools keep a full-width collapsible batch.
        assert.match(html, /^<div class="message-col"><div class="tool-activity-group /);
        assert.match(html, /class="tool-activity-body"[\s\S]*?class="tool-row /);
        assert.doesNotMatch(html, /class="turn-process-activity"/);
      }
      const fixtures = [
        [{ kind: "code", role: "content", text, highlight: false }, "pre", "tool-row-content"],
        [{ kind: "files", role: "files", paths: [text], hidden: 0 }, "div", "tool-file-list"],
        [{ kind: "matches", role: "matches", groups: [{ path: "src/a.ts", lines: [{ line: 1, text }] }], hidden: 0 }, "div", "tool-match-list"],
        [{ kind: "fields", role: "details", rows: [{ label: "value", value: text }] }, "dl", "tool-fields"],
        [{ kind: "diff", role: "diff", lines: [{ type: "add", text }], copy: text, hidden: 0 }, "div", "tool-diff"],
        [{ kind: "note", role: "notice", text }, "div", "tool-note"],
      ];
      for (const plain of [false, true]) {
        for (const [block, tag, className] of fixtures) {
          const html = render(createElement(ToolDetailBlocks, { blocks: [block], plain }));
          assert.match(html, new RegExp(`^<section class="tool-block${plain ? " is-plain" : ""}">`));
          // Section head (or accessible plain label) is followed immediately
          // by the payload, not an intrinsic-width wrapper.
          assert.ok(html.includes(`${plain ? "</span>" : "</div>"}<${tag} class="${className}"`));
          assert.ok(html.includes(text));
          assert.equal((html.match(/<section /g) ?? []).length, 1);
          assert.ok(html.endsWith("</section>"));
        }
      }
    }
    const rowSource = await readFile(new URL("../src/features/chat/transcript/ToolRow.tsx", import.meta.url), "utf8");
    const viewSource = await readFile(new URL("../../../packages/chat-ui/src/transcript.tsx", import.meta.url), "utf8");
    assert.match(viewSource, /details \? <div className="tool-row-body" id=\{detailsId\}>\{details\}<\/div> : null/);
    assert.match(rowSource, /<ToolRowView[\s\S]*?details=\{inlineOpen &&[\s\S]*?<ToolDetailBlocks blocks=\{blocks\} plain=\{runHead && action !== "script"\} streaming=\{status === "running" && !failed\} \/> : null\}/);
    // Nested delegates render the same row component, hence the same local
    // width contract; no copy of the outer prose width enters their props.
    const subagentSource = await readFile(new URL("../src/features/chat/transcript/SubagentTranscript.tsx", import.meta.url), "utf8");
    const activitySource = await readFile(new URL("../src/features/chat/transcript/ActivityGroup.tsx", import.meta.url), "utf8");
    assert.match(rowSource, /<SubagentTranscript run=\{run\} isActive=\{isActive\} \/>/);
    assert.match(subagentSource, /<ActivityGroup embedded items=\{part\.items\}/);
    assert.match(activitySource, /<ToolRow\s+message=\{item\.message\}\s+onUserInteraction=\{claimDisclosure\}/);
  } finally { await server.close(); }
});

/**
 * A tool row's leading glyph is part of its text, so it carries the same ink.
 *
 * `.tool-row-icon` used to answer to `--ds-text-muted` while the label beside it
 * answered to `--chat-tool-ink`, which are two different values in both themes:
 * the light outline sat at #657386 against a #4b5d71 label, and in dark the
 * muted token resolved to 52% white against an #afafaf label. The result read
 * as a washed-out outline next to solid text. `readability.css` had already
 * patched this for the thinking row alone; the fix belongs in the shared rule.
 */
test("a tool row paints its leading glyph and its label in one ink", () => {
  const toolInk = /color: var\(--chat-tool-meta-ink, var\(--ds-tool-meta-ink\)\);/;
  for (const [selector, label] of [
    [".tool-row-icon", ".tool-row-name"],
    [".tool-activity-icon", ".tool-activity-label"],
  ]) {
    assert.match(rule(selector), toolInk, `${selector} must use the tool ink`);
    assert.match(rule(label), toolInk, `${label} must use the tool ink`);
    // The muted token is the bug: it is a different value in both themes.
    assert.doesNotMatch(rule(selector), /--ds-text-muted/);
  }

  // Hover deepens the whole visible label -- name, summary and glyph. They read
  // as one sentence, so a name-only hover would split it into two inks. The
  // selector wraps across lines in the sheet, so match the source, not a rule
  // body.
  assert.match(
    styles,
    /\.tool-row-head\.is-run:has\(\.tool-row-header:not\(:disabled\)\):hover\s+\:is\(\.tool-row-name, \.tool-row-summary, \.tool-row-icon:not\(\.is-subagent\)\)\s*\{\s*color: var\(--ds-text-primary\);/,
  );

  // The subagent accent is a deliberate exception and must survive.
  assert.match(rule(".tool-row-icon.is-subagent"), /color: var\(--ds-accent\);/);

  // One definition: the thinking row no longer restates the glyph ink.
  assert.doesNotMatch(readabilityStyles, /\.tool-row\.thinking \.tool-row-icon,/);
});
