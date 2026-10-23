import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../electron/main/ipc/workspace-ipc.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("workspace-ipc.ts", source, ts.ScriptTarget.Latest, true);
function handler(name, exists = true) {
  let callback;
  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments[0]?.getText(file) === `IPC.invoke.${name}`) callback = node.arguments[1];
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(callback, `missing handler ${name}`);
  const calls = [], saves = [], guards = [];
  const globals = {
    host: { call: async (method, params) => {
      assert.equal(method, "session.exists", "attachment validation must never hydrate a transcript");
      calls.push({ method, params }); return { exists };
    } },
    ErrorCodes: { INVALID_ARGUMENT: "INVALID_ARGUMENT", NOT_FOUND: "NOT_FOUND" },
    assertMainWindowSender: (event) => guards.push(event.sender.id),
    consumeComposerPickerSelection: (token, owner) => { assert.equal(token, "owned-token"); assert.equal(owner, 7); return ["C:/photo.png"]; },
    dataDir: "C:/app-data",
    saveComposerPasteFiles: async (...args) => { saves.push(args); return [{ path: "saved.png", kind: "image" }]; },
    importComposerFiles: async (...args) => { saves.push(args); return [{ path: "saved.png", kind: "image" }]; },
    recordPastedClipboardFiles() {},
  };
  const js = ts.transpileModule(`const callback = ${callback.getText(file)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return { callback: new Function(...Object.keys(globals), `${js}\nreturn callback;`)(...Object.values(globals)), calls, saves, guards };
}
for (const name of ["composerPasteFiles", "composerImportFiles"]) {
  test(`${name}: new and historical sessions use only indexed existence validation`, async () => {
    for (const id of ["new-session", "old-session-with-large-history"]) {
      const f = handler(name);
      const result = await f.callback({ sender: { id: 7 } }, { sessionId: ` ${id} `, token: "owned-token", files: [{ name: "photo.png", data: new ArrayBuffer(8) }] });
      assert.deepEqual(f.calls, [{ method: "session.exists", params: { id } }]);
      assert.equal(f.saves.length, 1);
      assert.equal(f.saves[0][1], id);
      assert.equal(result.files[0].kind, "image");
      if (name === "composerPasteFiles") assert.deepEqual(f.guards, [7]);
    }
  });
  test(`${name}: missing/deleted sessions cannot save attachments`, async () => {
    const f = handler(name, false);
    await assert.rejects(f.callback({ sender: { id: 7 } }, { sessionId: "missing", token: "owned-token", files: [] }), { errorCode: "NOT_FOUND" });
    assert.equal(f.saves.length, 0);
  });
  test(`${name}: blank session IDs never reach the host or filesystem`, async () => {
    const f = handler(name);
    await assert.rejects(f.callback({ sender: { id: 7 } }, { sessionId: " " }), { errorCode: "INVALID_ARGUMENT" });
    assert.equal(f.calls.length, 0); assert.equal(f.saves.length, 0);
  });
}
