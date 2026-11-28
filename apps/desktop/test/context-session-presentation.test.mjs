import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/components/ContextUsageInspector.tsx", import.meta.url), "utf8");

test("context inspector owns animation and popover state per session, not per percentage", () => {
  let activeSessionId = "session-a";
  const exports = {};
  const js = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function("require", "exports", js)((name) => {
    if (name === "react/jsx-runtime") return require(name);
    if (name === "../stores/app-store") return { useAppStore: (select) => select({ activeSessionId }) };
    return {};
  }, exports);
  const props = { contextTokens: 96000, contextWindow: 100000 };
  const first = exports.ContextUsageInspector(props);
  assert.equal(first.key, "session-a");
  assert.equal(first.props.contextTokens, 96000);
  const updated = exports.ContextUsageInspector({ ...props, contextTokens: 43000 });
  assert.equal(updated.key, first.key, "same-session updates must retain normal CSS transitions");
  assert.equal(updated.type, first.type);
  activeSessionId = "session-b";
  const switched = exports.ContextUsageInspector({ ...props, contextTokens: 43000 });
  assert.notEqual(switched.key, first.key, "a session switch must reset old animated DOM and open popover state");
  assert.equal(switched.props.contextTokens, 43000);
  activeSessionId = undefined;
  assert.equal(exports.ContextUsageInspector(props).key, "home");
});

test("collapsed result badges are compact without shrinking paths or expanded tool text", () => {
  const css = readFileSync(new URL("../../../packages/chat-ui/src/readability.css", import.meta.url), "utf8");
  const badge = css.match(/\.thread-content \.tool-row-head :is\(\.tool-chip, \.tool-row-state,\s*\.tool-row-status, \.tool-row-diff-counts\.diff-counts\)\s*\{([^}]+)\}/)?.[1];
  assert.ok(badge);
  assert.match(badge, /font-size:\s*var\(--text-sm\)/);
  assert.match(badge, /line-height:\s*var\(--leading-normal\)/);
  const padding = css.match(/\.thread-content \.tool-row-head \.tool-chip\s*\{([^}]+)\}/)?.[1];
  assert.ok(padding);
  assert.match(padding, /padding:\s*0 4px/);
  const tokens = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
  const typography = readFileSync(new URL("../../../packages/chat-ui/src/typography.css", import.meta.url), "utf8");
  assert.match(typography, /--typography-sm:\s*12px;/);
  assert.match(tokens, /--text-sm:\s*calc\(var\(--typography-sm\) \* var\(--font-scale\)\)/);
  assert.match(css, /\.thread-content :is\(\.tool-row-content,[\s\S]*?font-size: var\(--text-base\)/);
});
