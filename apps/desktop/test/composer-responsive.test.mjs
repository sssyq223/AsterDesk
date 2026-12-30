import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as shared from "@asterdesk/shared";
import { zhCN } from "../../../packages/i18n/src/locales/zh-CN/index.ts";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();
const require = createRequire(import.meta.url);
const modules = new Map();
const t = (key) => key.split(".").reduce((value, part) => value?.[part], zhCN) ?? key;
// Render the real toolbar, picker, context ring, icons, tooltips and anchored
// triggers. The worktree chip is a sentinel here so its inclusion can be tested
// without mounting its independent store/API lifecycle.
function loadTs(url) {
  if (modules.has(url.href)) return modules.get(url.href);
  const exports = {};
  modules.set(url.href, exports);
  const code = ts.transpileModule(readFileSync(url, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function("require", "exports", code)((specifier) => {
    if (specifier.endsWith("/stores/app-store")) return { useAppStore: (select) => select({
      plugins: [{ id: "pi.worktree-display", enabled: true, bundled: true, source: "builtin" }],
      settings: {}, providers: [], sessions: [], activeSessionId: null, draftConfiguration: undefined,
    }) };
    if (specifier === "./ComposerWorktreeChip") {
      return { ComposerWorktreeChip: () => React.createElement("div", { "data-testid": "worktree-chip" }) };
    }
    if (specifier === "react-i18next") return { useTranslation: () => ({ t }) };
    if (specifier === "@asterdesk/shared") return shared;
    if (specifier.endsWith(".css")) return {};
    if (specifier.endsWith("?url")) {
      return { default: new URL(specifier.slice(0, -4), url).href };
    }
    if (!specifier.startsWith(".")) return require(specifier);
    const base = new URL(specifier, url);
    const resolved = [base, new URL(`${base.href}.tsx`), new URL(`${base.href}.ts`)]
      .find(candidate => existsSync(candidate));
    assert.ok(resolved, `missing source import ${specifier}`);
    return loadTs(resolved);
  }, exports);
  return exports;
}
const { ComposerToolbar } = loadTs(new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url));
const noop = () => {};
const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
function render(overrides = {}) {
  const previous = globalThis.window;
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      invoke: async () => ({ ok: true, data: { enabled: false, bindings: [] } }),
      on: () => () => {},
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    return renderToStaticMarkup(React.createElement(ComposerToolbar, {
      t, mode: "agent", composerPermissionMode: "auto", permissionOpen: false,
      setPermissionOpen: noop, modelReady: true, modelLabel: "Claude Long Model Name",
      thinkingLabel: "深度思考", thinkingLevel: "high", value: "draft", enhancementDraft: "draft",
      enhancementUndoText: null, hasDraftContent: true, configureActiveSession: noop,
      contextUsage: { usage, turnUsage: usage, contextWindow: 200000, contextTokens: 42000, tools: [] },
      modelMenu: { open: false, view: "root", thinkingMenuLevels: ["off", "high"], modelGroups: [], flatModels: [] },
      ...overrides,
    }));
  } finally { globalThis.window = previous; }
}

test("personal assistant composer omits the worktree control", () => {
  assert.match(render(), /data-testid="worktree-chip"/);
  assert.doesNotMatch(render({ assistantSimple: true }), /data-testid="worktree-chip"/);
});

const rules = [...styles.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
function rule(selector) {
  const found = rules.filter(([, selectors]) => selectors.trim().split(/,\s*/).includes(selector));
  assert.ok(found.length, `missing scoped rule ${selector}`);
  return found.at(-1)[2];
}

test("the composer has no voice chat launcher in either layout", () => {
  for (const assistantSimple of [false, true]) {
    assert.doesNotMatch(render({ assistantSimple }), /live-voice-control|语音对话|实时语音/);
  }
});

test("toolbar stays on one row and compacts labels using its actual composer width", () => {
  assert.match(styles, /\.composer-toolbar\s*\{[^}]*flex-wrap:\s*nowrap/);
  // The content band can be narrower than both the viewport and main pane.
  // Its own container must drive the layout, including after reopening it.
  assert.match(
    styles,
    /@container composer-stack \(max-width: 760px\)\s*\{[\s\S]*?\.composer-toolbar \{ flex-wrap: nowrap;/,
  );
  for (const side of ["left", "right"]) {
    const blocks = rules.filter(([, selectors]) => selectors.trim().split(/,\s*/).includes(`.composer-toolbar .composer-${side}`)).map(([, , body]) => body).join("\n");
    assert.match(blocks, /gap:\s*8px/);
    assert.match(blocks, /flex-wrap:\s*nowrap/);
    assert.doesNotMatch(blocks, /flex-wrap:\s*wrap/);
    assert.match(blocks, /max-width:\s*100%/);
    assert.match(blocks, /overflow:\s*visible/);
    assert.doesNotMatch(blocks, /overflow:\s*hidden|max-width:\s*(?:48|52|58)%/);
  }
  assert.match(styles, /\.composer-toolbar \.composer-model-thinking-chip\s*\{[^}]*width: auto;/);
  assert.match(styles, /@container composer-stack \(max-width: 760px\)[\s\S]*?\.composer-toolbar \.composer-model-thinking-chip \{[^}]*width: auto;\s*min-width: 28px;/);
  assert.match(styles, /\.composer-toolbar \.composer-model-thinking-level\s*\{[^}]*flex: 0 0 auto;/);
  assert.match(styles, /@container composer-stack \(max-width: 400px\)[\s\S]*?\.composer-model-thinking-level,[\s\S]*?display:\s*none;/);
  assert.doesNotMatch(styles, /composer-model-thinking-icon/);
  assert.doesNotMatch(styles, /\.composer-right \.composer-model-thinking-chip\s*\{[^{}]*width:\s*32px/);
});

test("toolbar icon-only targets stay 28px while context usage reserves room for its right-side percentage", () => {
  for (const target of ["icon-btn-square", "composer-enhance-btn.is-loading", "send-btn", "stop-btn"]) {
    const body = rule(`.composer-toolbar .${target}`);
    assert.match(body, /width:\s*28px/);
    assert.match(body, /height:\s*28px/);
    assert.match(body, /flex:\s*0 0 28px/);
    assert.match(body, /padding:\s*0/);
  }
  const contextTrigger = rule(".composer-toolbar .context-inspector-trigger");
  assert.match(contextTrigger, /min-width:\s*28px/);
  assert.match(contextTrigger, /padding-inline:\s*2px/);
  for (const target of ["icon-btn > svg", "context-inspector-ring", "send-btn > svg", "stop-btn > svg", "composer-enhance-btn .tool-spinner"]) {
    const body = rule(`.composer-toolbar .${target}`);
    assert.match(body, /width:\s*var\(--ds-icon-size-body\)/);
    assert.match(body, /height:\s*var\(--ds-icon-size-body\)/);
  }
});

test("SSR preserves permission text with shield in all modes, model/thinking text, and ordered right actions", () => {
  for (const mode of ["agent", "plan", "goal"]) {
    for (const permission of ["auto", "ask", "accept-edits"]) {
      const html = render({ mode, composerPermissionMode: permission });
      const permissionButton = html.match(/<button[^>]*class="[^"]*mode-chip[^>]*>[\s\S]*?<\/button>/)?.[0];
      assert.ok(permissionButton);
      assert.match(permissionButton, /lucide-shield[\s\S]*<span class="text-sm">/);
      assert.ok(permissionButton.includes(t({ auto: "chat.permissionMenu.fullShort", ask: "chat.permissionMenu.askTitle", "accept-edits": "chat.permissionAcceptEdits" }[permission])));
      assert.doesNotMatch(html, /composer-mode-chip/);
      const right = html.slice(html.indexOf('class="composer-right"'));
      assert.match(right, /context-inspector-trigger[\s\S]*composer-model-thinking-chip[\s\S]*composer-enhance-btn[\s\S]*send-btn/);
      assert.match(right, /composer-model-thinking-model">Claude Long Model Name<\/span>/);
      assert.match(right, /composer-model-thinking-level">深度思考<\/span>/);
      for (const svg of html.matchAll(/<svg\b[^>]*>/g)) {
        if (svg[0].includes("context-inspector-ring")) continue; // sized by scoped CSS above
        if (svg[0].includes("composer-plus-glyph")) {
          assert.match(svg[0], /width="20"/);
          assert.match(svg[0], /height="20"/);
          continue; // the attachment disc and plus share one 20px SVG
        }
        if (svg[0].includes('width="11"')) continue;
        assert.match(svg[0], /width="15"/);
        assert.match(svg[0], /height="15"/);
    }
  }
  }
});

test("SSR keeps stop/send and loading/undo controls reachable rather than dropping them on narrow-layout states", () => {
  const stopping = render({ runActive: true, hasDraftContent: false });
  assert.match(stopping, /class="stop-btn"[\s\S]*width="11"/);
  assert.doesNotMatch(stopping, /class="send-btn"/);
  const loading = render({ enhancingPrompt: true, enhancementUndoText: "before" });
  assert.match(loading, /composer-enhance-btn is-loading/);
  assert.match(loading, /aria-busy="true"/);
  assert.match(loading, /tool-spinner/);
  assert.match(loading, /composer-enhance-undo/);
  assert.match(loading, /class="send-btn"/);
});

test("permission menu renders descriptive tiers and submits unchanged policy values", async () => {
  const previous = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const calls = [];
    const errors = [];
    const tree = ComposerToolbar({ t, mode: "agent", composerPermissionMode: "auto", permissionOpen: true,
      value: "", enhancementDraft: "", modelReady: true, hasDraftContent: false,
      setPermissionOpen: (open) => calls.push(["open", open]), controlsBlocked: false,
      modelMenu: { open: false }, configureActiveSession: async (config) => calls.push(["configure", config]),
      providerId: "p", modelId: "m", thinkingLevel: "high", showToast: (...args) => errors.push(args),
    });
    const nodes = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!React.isValidElement(node)) return;
      nodes.push(node); walk(node.props.children);
    };
    walk(tree);
    const menu = nodes.find((node) => node.props.className === "composer-permission");
    assert.equal(menu.props.open, true);
    const html = renderToStaticMarkup(React.createElement(React.Fragment, null, menu.props.children));
    for (const text of ["应如何批准 AI 操作", "请求批准", "允许编辑", "完全访问权限", "自动批准工作区内文件编辑", "系统权限"]) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /全自动|不受限制|仅对检测到的风险/);
    const options = nodes.filter((node) => node.props.role === "menuitemradio");
    assert.equal(options.length, 3);
    assert.deepEqual(options.map((node) => node.props["aria-checked"]), [false, false, true]);
    assert.match(options[2].props.className, /is-full-access/);
    for (const option of options) await option.props.onClick();
    assert.deepEqual(calls.filter(([type]) => type === "configure").map(([, config]) => config.permissionMode), ["ask", "accept-edits", "auto"]);
    assert.equal(errors.length, 0);
  } finally { globalThis.window = previous; }
});
