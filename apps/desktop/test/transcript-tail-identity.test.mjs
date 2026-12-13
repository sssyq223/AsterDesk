import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url), "utf8");
const parsed = ts.createSourceFile("AssistantTurn.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const keySource = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "transcriptEntryKey").getText(parsed);
const tailSource = parsed.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => declaration.name.getText(parsed) === "TranscriptRow")).getText(parsed);
const exports = {};
const requireStub = (id) => {
  assert.equal(id, "react/jsx-runtime");
  return { jsx: (type, props, key) => ({ type, props, key }) };
};
new Function("require", "exports", "memo", "TranscriptEntryView", ts.transpileModule(keySource + tailSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText)(requireStub, exports, (component) => component, function TranscriptEntryView() {});
const render = (entry) => exports.TranscriptRow({ entry, isRunning: true, isActive: true });

test("tail identity isolates three consecutive turns while preserving same-turn streaming state", () => {
  let mounted;
  function update(id, count) {
    const element = render({ kind: "assistant-turn", id, messages: [] });
    // React reuses refs for the same type/key, and remounts when the key changes.
    if (!mounted || mounted.key !== element.key) mounted = { key: element.key, count: 0 };
    mounted.count = Math.max(mounted.count, count);
    return mounted.count;
  }
  assert.equal(update("old", 305), 305);
  assert.equal(update("old", 304), 305);
  assert.equal(update("previous-user", 1), 1);
  assert.equal(update("previous-user", 9), 9);
  assert.equal(update("latest-user", 1), 1);
  assert.equal(update("latest-user", 7), 7);
});

test("tail key follows the same canonical identities as history, not array position", () => {
  assert.equal(render({ kind: "assistant-turn", id: "turn-a" }).key, "turn-a");
  assert.notEqual(render({ kind: "assistant-error", message: { id: "turn-a" } }).key, "turn-a");
  assert.equal(render({ kind: "compaction", mark: { id: "cp-a" } }).key, "cp-a");
  assert.equal(render({ kind: "message", message: { id: "user-a" } }).key, "user-a");
});
