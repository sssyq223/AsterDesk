import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createRemoteWorkspaceFilesReader } = await import("../electron/main/services/plugin-remote-workspace-files.ts");

function fixture() {
  let binding = { hostKey: "paired-host", path: "/remote/project" };
  let resolve;
  const requests = [];
  const original = { readWorkspacePluginFiles: (hostKey, request) => {
    requests.push({ hostKey, request });
    return new Promise((done) => { resolve = done; });
  } };
  let transport = original;
  const read = createRemoteWorkspaceFilesReader({
    binding: () => binding,
    transport: () => transport,
  });
  return { read, requests, finish: (result) => resolve(result),
    mutate: (next) => Object.assign(binding, next),
    bind: (next) => { binding = next; }, connect: (next) => { transport = next; } };
}
const input = { workspacePath: "remote-project:project", operation: "list", ref: ".", scope: ["**"] };

test("remote plugin service selects persisted binding and forwards scope", async () => {
  const f = fixture();
  const pending = f.read(input);
  assert.deepEqual(f.requests, [{ hostKey: "paired-host", request: {
    path: "/remote/project", operation: "list", ref: ".", scope: ["**"],
  } }]);
  const result = { entries: [] };
  f.finish(result);
  assert.equal(await pending, result);
});

for (const [name, change] of [
  ["deleted", (f) => f.bind(undefined)],
  ["different host", (f) => f.bind({ hostKey: "other", path: "/remote/project" })],
  ["different path", (f) => f.bind({ hostKey: "paired-host", path: "/other" })],
  ["mutated host", (f) => f.mutate({ hostKey: "other" })],
  ["mutated path", (f) => f.mutate({ path: "/other" })],
  ["transport replaced", (f) => f.connect({})],
]) {
  test(`remote plugin service discards result after binding ${name}`, async () => {
    const f = fixture();
    const pending = f.read(input);
    change(f);
    f.finish({ entries: [] });
    await assert.rejects(pending, { code: "WORKSPACE_CHANGED" });
  });
}

test("missing remote binding or transport never calls another reader", async () => {
  const f = fixture();
  f.bind(undefined);
  await assert.rejects(f.read(input), { code: "WORKSPACE_CHANGED" });
  assert.deepEqual(f.requests, []);
  f.bind({ hostKey: "paired-host", path: "/remote/project" });
  f.connect(null);
  await assert.rejects(f.read(input), { code: "UNSUPPORTED" });
  assert.deepEqual(f.requests, []);
});
