import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { splitChatText } from "../src/lib/chat-links.ts";
import { verifiedChatSegments } from "../src/lib/verified-chat-files.ts";
const require = createRequire(import.meta.url);
const ts = require("typescript");
const source = readFileSync(new URL("../src/hooks/use-verified-chat-text.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;

// Exercise the real hook body with a deterministic memo/store harness. Any
// effect, async API dependency or local state would fail instead of being mocked away.
function fixture() {
  let state = { activeSessionId: "one", workspace: undefined };
  const module = { exports: {} };
  runInNewContext(code, {
    exports: module.exports,
    require(name) {
      if (name === "react") return { useMemo: fn => fn() };
      if (name === "../lib/chat-links") return { splitChatText };
      if (name === "../lib/verified-chat-files") return { verifiedChatSegments };
      if (name === "../stores/app-store") return { useAppStore: select => select(state) };
      throw new Error(`Unexpected rendering dependency: ${name}`);
    },
  });
  return {
    render: (text, attachments) => JSON.parse(JSON.stringify(module.exports.useVerifiedChatText(text, attachments))),
    switchTo: (activeSessionId, path) => { state = { activeSessionId, workspace: path ? { path } : undefined }; },
  };
}
const text = String.raw`"D:\AsterDesk-worktrees\git-repo-ui\docs\adr\0303-work-panel-views-as-webview.md"，你看看这个文档，再倒着看看sessions\e80a82a0-e8bc-4a99-bd9b-7c0e413a2317.jsonl，这个会话记录，评估一下C方案 换 <webview>的大改动`;
const fileTargets = segments => segments.filter(s => s.kind === "target" && s.target.kind === "file");

test("reported Windows path stays full text on first render and after returning to the session", () => {
  const h = fixture();
  const initial = h.render(text);
  assert.equal(fileTargets(initial).length, 0);
  assert.equal(initial.map(s => s.text).join(""), text);
  for (let i = 0; i < 3; i++) {
    h.switchTo("other", "D:\\another-project"); h.render("see other.ts");
    h.switchTo("one");
    assert.deepEqual(h.render(text, []), initial);
    assert.deepEqual(fixture().render(text), initial);
  }
});
test("workspace metadata arrival and attachment array recreation do not promote bare paths", () => {
  const h = fixture();
  for (const root of [undefined, "D:\\AsterDesk-worktrees\\git-repo-ui", undefined]) {
    h.switchTo("one", root);
    const segments = h.render(text, []);
    assert.equal(fileTargets(segments).length, 0);
    assert.equal(segments.map(s => s.text).join(""), text);
  }
});
test("explicit @ refs and structured attachment chips remain available synchronously", () => {
  const h = fixture(); h.switchTo("one", "/project");
  const prose = "Open @src/App.tsx and report.md";
  const attachments = [{ ref: "report.md" }];
  const segments = h.render(prose, attachments);
  assert.deepEqual(fileTargets(segments).map(s => s.target.path), ["src/App.tsx", "report.md"]);
  assert.deepEqual(h.render(prose, [{ ref: "report.md" }]), segments);
});
test("URL links remain clickable and dotted prose stays text", () => {
  const h = fixture();
  const segments = h.render("使用llama.cpp，参考 https://example.com");
  assert.equal(fileTargets(segments).length, 0);
  assert.equal(segments.filter(s => s.kind === "target" && s.target.kind === "url").length, 1);
});
test("no delayed rendering update is scheduled after the initial render", async () => {
  const h = fixture();
  const before = h.render(text);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.render(text), before);
  assert.doesNotMatch(source, /useEffect|useState|fsResolveRef|scheduleVerification|activeSessionId/);
});
