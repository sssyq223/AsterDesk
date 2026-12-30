import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildToolPresentation } = await import("../src/lib/tool-presentation.ts");
const preview = { id: "tool-1", role: "tool", toolName: "Bash", content: "preview", toolResult: { details: { stdout: "preview", exitCode: 0 } }, displayTruncated: true };
const full = { ...preview, displayTruncated: false, toolResult: { details: { stdout: "x".repeat(180000) + "END", exitCode: 0, truncated: true } } };
function harness() {
  const source = readFileSync(new URL("../src/hooks/use-tool-message-detail.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const slots = [], effects = [], calls = [];
  let cursor = 0, args = ["s", preview, false], activeSessionId = "s", selectingSessionId;
  const same = (a, b) => a && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) { const i = cursor++; slots[i] ??= { value: initial }; return [slots[i].value, v => { slots[i].value = typeof v === "function" ? v(slots[i].value) : v; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useEffect(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, fn, cleanup: fn() }; }); },
  };
  const exports = {};
  new Function("require", "exports", js)(name => {
    if (name === "react") return react;
    if (name === "../stores/app-store") return { useAppStore: select => select({ activeSessionId, selectingSessionId }) };
    if (name === "../lib/api") return { api: { getSessionMessage: (sessionId, messageId) => new Promise((resolve, reject) => calls.push({ sessionId, messageId, resolve, reject })) } };
    throw Error(name);
  }, exports);
  const render = (next = args) => { args = next; cursor = 0; const value = exports.useToolMessageDetail(...args); effects.splice(0).forEach(fn => fn()); return value; };
  return { calls, render, select(id) { activeSessionId = id; selectingSessionId = undefined; return render(); },
    beginSelection(id) { selectingSessionId = id; return render(); },
    async flush() { for (let i = 0; i < 4; i++) await Promise.resolve(); return render(); },
    replay() { for (const slot of slots) if (slot?.fn) { slot.cleanup?.(); slot.cleanup = slot.fn(); } },
    dispose() { for (const slot of slots) slot?.cleanup?.(); },
  };
}
test("only an open truncated tool requests exact detail; rerenders and StrictMode do not duplicate it", async () => {
  const h = harness(); h.render(); assert.equal(h.calls.length, 0);
  h.render(["s", { ...preview, displayTruncated: false }, true]);
  h.render(["s", { ...preview, role: "assistant" }, true]);
  h.render([undefined, preview, true]); assert.equal(h.calls.length, 0);
  assert.equal(h.render(["s", preview, true]).busy, true);
  h.render(); h.replay(); assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].sessionId, "s"); assert.equal(h.calls[0].messageId, "tool-1");
  h.calls[0].resolve({ message: full });
  const value = await h.flush(); assert.equal(value.message, full); assert.equal(value.busy, false);
  h.render(); assert.equal(h.calls.length, 1);
  assert.equal(preview.toolResult.details.stdout, "preview", "never mutate canonical preview");
});

test("stable retained owners cancel hidden detail reads and resume only when selected", async () => {
  const h = harness();
  h.render(["s", preview, true]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.beginSelection("other").busy, false, "navigation fences the old owner before a cold read commits");
  h.calls[0].resolve({ message: full });
  assert.equal((await h.flush()).message, preview);
  h.select("third"); h.select("fourth");
  assert.equal(h.calls.length, 1, "hidden readers must not request more detail");
  assert.equal(h.select("s").busy, true);
  assert.equal(h.calls.length, 2);
  h.calls[1].resolve({ message: full });
  assert.equal((await h.flush()).message, full);
  h.render(["s", preview, false]);
  h.select("other"); h.select("s");
  assert.equal(h.calls.length, 2, "closed rows stay inert during navigation");
  h.dispose();
});
test("collapse, hidden pane, session switch, ID change and same-ID replacement fence late completions", async () => {
  for (const next of [["s", preview, false], [undefined, preview, true], ["other", preview, true], ["s", { ...preview, id: "tool-2" }, true], ["s", { ...preview, content: "new version" }, true]]) {
    const h = harness(); h.render(["s", preview, true]); h.render(next);
    h.calls[0].resolve({ message: full });
    const value = await h.flush(); assert.equal(value.message, next[1]); assert.equal(value.error, undefined);
    h.dispose();
  }
});
test("collapse/reopen reuses an in-flight read but releases full results after collapse", async () => {
  const h = harness(); h.render(["s", preview, true]); h.render(["s", preview, false]); h.render(["s", preview, true]);
  assert.equal(h.calls.length, 1); h.calls[0].resolve({ message: full }); assert.equal((await h.flush()).message, full);
  assert.equal(h.render(["s", preview, false]).message, preview);
  h.render(["s", preview, true]); assert.equal(h.calls.length, 2);
});
test("read errors, missing/wrong/incomplete messages are explicit and retryable", async () => {
  for (const result of [Error("offline"), { message: null }, { message: { ...full, id: "wrong" } }, { message: preview }]) {
    const h = harness(); h.render(["s", preview, true]);
    if (result instanceof Error) h.calls[0].reject(result); else h.calls[0].resolve(result);
    const failed = await h.flush(); assert.ok(failed.error); assert.equal(failed.busy, false); assert.equal(failed.message, preview);
    failed.retry(); h.render(); h.render(); assert.equal(h.calls.length, 2);
    h.calls[1].resolve({ message: full }); const recovered = await h.flush(); assert.equal(recovered.message, full); assert.equal(recovered.error, undefined);
  }
});
test("full long text remains in the existing tool presentation and execution truncation is not bypassed", () => {
  const blocks = buildToolPresentation(full, { hideSummaryArg: true });
  assert.ok(blocks.some(block => block.text === full.toolResult.details.stdout));
  assert.equal(full.toolResult.details.truncated, true);
  const row = readFileSync(new URL("../src/features/chat/transcript/ToolRow.tsx", import.meta.url), "utf8");
  assert.match(row, /buildToolPresentation\(detailMessage/);
  assert.match(row, /<ToolDetailBlocks\s+[^>]*blocks=\{blocks\}/);
  assert.match(row, /onClick=\{detail.retry\}/);
});
