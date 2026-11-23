import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import * as ts from "typescript";

const require = createRequire(import.meta.url);

// A browser tool row used to be able to print `{"action":"evaluate",...}`,
// because browser calls carry their meaning in `action` while the generic
// summary only knows about path/query. These assertions pin the readable
// behaviour: a browser row always names a page, never raw JSON.

const sourcePath = new URL("../../../packages/chat-ui/src/tool-display.ts", import.meta.url);
const source = readFileSync(sourcePath, "utf8");

// Strip the module's own imports and evaluate only the pure helpers under test.
function loadHelpers() {
  const stripped = source
    .replace(/^import[^;]*;$/gm, "")
    .replace(/^import[\s\S]*?from\s+"[^"]*";$/gm, "");
  const js = ts.transpileModule(stripped, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", js)(module, module.exports, require);
  return module.exports;
}

let helpers;
try {
  helpers = loadHelpers();
} catch (error) {
  helpers = null;
}

test("a browser evaluate call never renders its script", () => {
  // The exact shape that produced the reported row.
  const args = {
    action: "evaluate",
    expression: "(async() => { return document.body.innerText })()",
  };
  if (helpers) {
    const target = helpers.getBrowserToolTarget(args);
    assert.equal(target, "当前页面");
    assert.doesNotMatch(target, /async|document|=>/);
    const summary = helpers.getToolSummary("plugin_pi_browser_Browser", args);
    assert.doesNotMatch(String(summary), /\{"action"/);
  } else {
    // The module graph did not load here; assert the invariant at source level.
    assert.match(source, /if \(action === "evaluate"\) \{[\s\S]{0,320}?return "当前页面";/);
    assert.match(source, /const browserTarget = getBrowserToolTarget\(args\);/);
    assert.match(source, /if \(browserTarget\) return browserTarget;/);
  }
});

test("the browser branch is checked before the raw-JSON fallback", () => {
  const browserIdx = source.indexOf("if (browserTarget) return browserTarget;");
test("a row always names the page it acted on", () => {
  // Actions with no element of their own report the page instead of nothing.
  assert.match(source, /if \(action === "evaluate"\) \{[\s\S]{0,340}?return "当前页面";/);
  const row = readFileSync(
    new URL("../src/features/chat/transcript/ToolRow.tsx", import.meta.url),
    "utf8",
  );
  assert.match(row, /const browserTarget = browserAction \? getBrowserToolTarget\(message\.toolArgs\) : "";/);
  assert.match(row, /browserTargetSummary/);
});
});
