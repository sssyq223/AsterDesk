import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";

const source = fileURLToPath(new URL("../electron/main/persistence-outbox.ts", import.meta.url));
const entry = { key: "s:m", sessionId: "s", message: { id: "m", role: "assistant", parts: [] } };
const fixture = async (t) => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "outbox-atomic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  await outbox.enqueue(entry, () => null);
  const path = join(dir, "session-message-outbox.json");
  return { dir, path, before: await readFile(path, "utf8") };
};

function interruptClear(dir, mode, operation) {
  const child = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const fsp = require('node:fs/promises');
    const { syncBuiltinESMExports } = require('node:module');
    const { pathToFileURL } = require('node:url');
    const { join } = require('node:path');
    const mode = process.argv[3];
    const path = join(process.argv[2], 'session-message-outbox.json');
    const before = fs.readFileSync(path, 'utf8');
    const originalWrite = fsp.writeFile;
    const originalRename = fsp.rename;
    let injected = false;
    fsp.writeFile = async (path, data, ...options) => {
      if (String(data).trim() === '[]' && mode === 'interrupt') {
        fs.writeFileSync(path, '{"version":1');
        process.exit(73);
      }
      return originalWrite(path, data, ...options);
    };
    fsp.rename = async (from, to) => {
      if (mode === 'rename-failure' && String(to).endsWith('session-message-outbox.json')) {
        injected = true;
        throw Object.assign(new Error('injected rename failure'), { code: 'EACCES' });
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    (async () => {
      const { PersistenceOutbox } = await import(pathToFileURL(process.argv[1]).href);
      const outbox = new PersistenceOutbox(process.argv[2], () => undefined);
      const flush = () => outbox.flush(() => ({ isAvailable: () => true, call: async () => undefined }));
      const clear = () => process.argv[4] === "delete" ? outbox.dropSession("s") : flush();
      if (mode === 'rename-failure') {
        await assert.rejects(clear(), /injected rename failure/);
        assert.equal(injected, true);
        assert.equal(fs.readFileSync(path, 'utf8'), before);
        fsp.rename = originalRename;
        syncBuiltinESMExports();
        await outbox.enqueue({ key: "s:next", sessionId: "s", message: { id: "next" } }, () => null);
        await flush();
      } else {
        await clear();
        throw new Error('interruption was not reached');
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  return spawnSync(process.execPath, ["--no-warnings", "-e", child, source, dir, mode, operation], { encoding: "utf8", timeout: 15000 });
}

for (const operation of ["flush", "delete"]) {
  test(`${operation}: interrupted empty snapshot preserves the recovery file and can replay`, async (t) => {
    const f = await fixture(t);
    const child = interruptClear(f.dir, "interrupt", operation);
    assert.equal(child.status, 73, child.stderr || child.error?.message);
    assert.equal(await readFile(f.path, "utf8"), f.before);
    const recovered = new PersistenceOutbox(f.dir, () => undefined);
    const calls = [];
    await recovered.flush(() => ({ isAvailable: () => true, call: async (method, params) => calls.push({ method, params }) }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.message.id, "m");
    assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")), []);
  });

  test(`${operation}: empty snapshot rename errors preserve recovery data and allow a later flush`, async (t) => {
    const f = await fixture(t);
    const child = interruptClear(f.dir, "rename-failure", operation);
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")), []);
  });
}

test("deleting the final queued session stays empty after reopening", async (t) => {
  const f = await fixture(t);
  const outbox = new PersistenceOutbox(f.dir, () => undefined);
  await outbox.dropSession("s");
  assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")), []);
  const reopened = new PersistenceOutbox(f.dir, () => undefined);
  const replayed = [];
  await reopened.flush(() => ({
    isAvailable: () => true,
    call: async (_method, params) => replayed.push(params),
  }));
  assert.deepEqual(replayed, []);
  assert.equal(reopened.size(), 0);
});
