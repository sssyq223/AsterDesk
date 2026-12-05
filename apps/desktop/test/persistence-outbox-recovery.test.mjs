import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";

const filename = "session-message-outbox.json";
const entry = { key: "s:m", sessionId: "s", turnId: "t", message: { id: "m", content: "kept" } };
const host = (calls) => () => ({ isAvailable: () => true, call: async (method, params) => calls.push({ method, params }) });
async function fixture(t, raw) {
  const dir = await fs.mkdtemp(join(process.env.PI_SCRATCH_DIR, "outbox-recovery-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, filename);
  if (raw !== undefined) await fs.writeFile(path, raw);
  const logs = [];
  return { dir, path, logs, create: () => new PersistenceOutbox(dir, (...row) => logs.push(row)) };
}
async function copies(dir) {
  return (await fs.readdir(dir)).filter((name) => name.startsWith(`${filename}.corrupt-`));
}
function patchFs(t, name, replacement) {
  const original = fs[name];
  // Builtin namespace exports are read-only; synchronize the CommonJS owner.
  return import("node:module").then(({ createRequire }) => {
    const owner = createRequire(import.meta.url)("node:fs/promises");
    owner[name] = (...args) => replacement(original, ...args);
    syncBuiltinESMExports();
    const restore = () => { owner[name] = original; syncBuiltinESMExports(); };
    t.after(restore);
    return restore;
  });
}

for (const [name, raw, reason] of [
  ["malformed binary", Buffer.from([0xff, 0x00, 0x7b]), "invalid UTF-8"],
  ["truncated", Buffer.from('[{"key":"s:m"'), "invalid JSON"],
  ["non-array", Buffer.from('{"unknown":"format"}'), "outbox must be an array"],
  ["null", Buffer.from('null'), "outbox must be an array"],
  ["primitive row", Buffer.from('[42]'), "outbox contains invalid entries"],
  ["invalid turn id", Buffer.from(JSON.stringify([{ ...entry, turnId: 42 }])), "outbox contains invalid entries"],
  ["mixed schema", Buffer.from(JSON.stringify([entry, { key: "bad", sessionId: "s" }])), "outbox contains invalid entries"],
]) {
  test(`${name}: preserves exact bytes before replacing the outbox`, async (t) => {
    const f = await fixture(t, raw);
    const outbox = f.create();
    await outbox.flush(() => null);
    const backups = await copies(f.dir);
    assert.equal(backups.length, 1);
    assert.deepEqual(await fs.readFile(join(f.dir, backups[0])), raw);
    assert.deepEqual(await fs.readFile(f.path), raw);
    await outbox.enqueue({ ...entry, key: "s:new", message: { id: "new" } }, () => null);
    const persisted = JSON.parse(await fs.readFile(f.path, "utf8"));
    assert.equal(persisted.at(-1).message.id, "new");
    if (name === "mixed schema") assert.deepEqual(persisted[0], entry);
    assert.equal(f.logs.find((row) => row[1] === "session persistence outbox quarantined")?.[2].reason, reason);
    assert.deepEqual(await fs.readFile(join(f.dir, backups[0])), raw);
  });
}

test("two corrupted startups never overwrite earlier quarantine copies", async (t) => {
  const first = Buffer.from('{"first":');
  const second = Buffer.from('["second"');
  const f = await fixture(t, first);
  await f.create().enqueue(entry, () => null);
  const [oldCopy] = await copies(f.dir);
  await fs.writeFile(f.path, second);
  await f.create().enqueue(entry, () => null);
  const backups = await copies(f.dir);
  assert.equal(backups.length, 2);
  assert.deepEqual(await fs.readFile(join(f.dir, oldCopy)), first);
  assert.deepEqual(await fs.readFile(join(f.dir, backups.find((name) => name !== oldCopy))), second);
});

test("valid restart preserves order, replacement dedup, transient retry and host payloads", async (t) => {
  const next = { ...entry, key: "s:next", message: { id: "next" } };
  const raw = Buffer.from(JSON.stringify([entry, next]));
  const f = await fixture(t, raw);
  const outbox = f.create();
  await outbox.flush(() => null);
  assert.deepEqual(await fs.readFile(f.path), raw);
  await outbox.enqueue({ ...entry, message: { id: "m", content: "new snapshot" } }, () => null);
  await outbox.flush(() => ({ isAvailable: () => true, call: async () => { throw new Error("busy"); } }));
  assert.equal(outbox.size(), 2);
  const calls = [];
  await f.create().flush(host(calls));
  assert.deepEqual(calls.map((call) => call.params.message.id), ["m", "next"]);
  assert.equal(calls[0].params.message.content, "new snapshot");
  assert.equal(calls[0].params.turnId, "t");
  assert.ok(calls.every((call) => call.method === "session.appendMessage"));
  assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), []);
  assert.deepEqual(await copies(f.dir), []);
});

test("missing file is normal and the first enqueue becomes durable", async (t) => {
  const f = await fixture(t);
  const outbox = f.create();
  await outbox.flush(() => null);
  await outbox.enqueue(entry, () => null);
  assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), [entry]);
  assert.deepEqual(f.logs, []);
  assert.deepEqual(await copies(f.dir), []);
});

for (const stage of ["open", "write", "sync", "close"]) {
  test(`quarantine ${stage} failure blocks enqueue/flush/delete without losing original or pending entries`, async (t) => {
    const raw = Buffer.from(JSON.stringify([entry, null]));
    const f = await fixture(t, raw);
    const restore = await patchFs(t, "open", async (original, path, ...args) => {
      if (!String(path).includes(".corrupt-")) return original(path, ...args);
      const error = Object.assign(new Error(`quarantine ${stage} denied`), { code: "EACCES" });
      if (stage === "open") throw error;
      const handle = await original(path, ...args);
      const method = stage === "write" ? "writeFile" : stage;
      const action = handle[method].bind(handle);
      handle[method] = async (...values) => {
        if (stage === "close") await action(...values);
        throw error;
      };
      return handle;
    });
    const outbox = f.create();
    const next = { ...entry, key: "s:new", message: { id: "new" } };
    await assert.rejects(outbox.enqueue(next, () => null), /outbox.*blocked/i);
    assert.equal(outbox.size(), 2);
    const calls = [];
    await assert.rejects(outbox.flush(host(calls)), /outbox.*blocked/i);
    await assert.rejects(outbox.dropSession("s"), /outbox.*blocked/i);
    assert.equal(outbox.size(), 2);
    assert.deepEqual(calls, []);
    assert.deepEqual(await fs.readFile(f.path), raw);
    assert.ok(f.logs.some((row) => row[1] === "session persistence outbox recovery blocked"));
    restore();
    // Fail closed for this instance even after permissions recover; restart
    // rereads the original before it can authorize disk replacement.
    await assert.rejects(outbox.enqueue(next, () => null), /outbox.*blocked/i);
    assert.deepEqual(await fs.readFile(f.path), raw);
    await f.create().flush(host(calls));
    assert.deepEqual(calls.map((call) => call.params.message.id), ["m"]);
  });
}

test("read access error is not corruption, preserves the file and blocks future replacement", async (t) => {
  const raw = Buffer.from(JSON.stringify([entry]));
  const f = await fixture(t, raw);
  const restore = await patchFs(t, "readFile", async (original, path, ...args) => {
    if (String(path) === f.path) throw Object.assign(new Error("read denied"), { code: "EACCES" });
    return original(path, ...args);
  });
  const outbox = f.create();
  // No pending entries: startup remains usable even with a blocked outbox.
  await outbox.flush(() => null);
  await assert.rejects(outbox.enqueue(entry, () => null), /outbox.*blocked/i);
  await assert.rejects(outbox.flush(host([])), /outbox.*blocked/i);
  restore();
  assert.equal(outbox.size(), 1);
  assert.deepEqual(await fs.readFile(f.path), raw);
  assert.deepEqual(await copies(f.dir), []);
  assert.ok(f.logs.some((row) => row[1] === "session persistence outbox read failed"));
});

test("automatic flush observes disk errors after an otherwise durable enqueue", async (t) => {
  const f = await fixture(t);
  let observed;
  const logged = new Promise((resolve) => { observed = resolve; });
  const outbox = new PersistenceOutbox(f.dir, (...row) => {
    if (row[1] === "session persistence background flush failed") observed(row);
  });
  const restore = await patchFs(t, "rename", async (original, from, to) => {
    const pending = JSON.parse(await fs.readFile(from, "utf8"));
    if (pending.length === 0) throw new Error("empty rename denied");
    return original(from, to);
  });
  await outbox.enqueue(entry, host([]));
  const row = await logged;
  assert.match(String(row[2]), /empty rename denied/);
  restore();
  const replayed = [];
  await f.create().flush(host(replayed));
  assert.equal(replayed.length, 1);
});

test("quarantine name collision never replaces an existing sidecar", async (t) => {
  const raw = Buffer.from('["broken"');
  const f = await fixture(t, raw);
  const older = Buffer.from("older recovery bytes");
  let sidecar;
  await patchFs(t, "open", async (original, path, ...args) => {
    if (String(path).includes(".corrupt-")) {
      sidecar = path;
      await fs.writeFile(path, older);
    }
    return original(path, ...args);
  });
  const outbox = f.create();
  await assert.rejects(outbox.enqueue(entry, () => null), /outbox.*blocked/i);
  assert.deepEqual(await fs.readFile(sidecar), older);
  assert.deepEqual(await fs.readFile(f.path), raw);
});

test("enqueue waits for preservation to close before replacing any bytes", async (t) => {
  const raw = Buffer.from('["torn"');
  const f = await fixture(t, raw);
  let release, reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const preserving = new Promise((resolve) => { reached = resolve; });
  t.after(() => release());
  await patchFs(t, "open", async (original, path, ...args) => {
    const handle = await original(path, ...args);
    if (String(path).includes(".corrupt-")) {
      const close = handle.close.bind(handle);
      handle.close = async () => { reached(); await gate; await close(); };
    }
    return handle;
  });
  const outbox = f.create();
  let settled = false;
  const enqueue = outbox.enqueue(entry, () => null).then(() => { settled = true; });
  await preserving;
  try {
    assert.equal(settled, false);
    assert.deepEqual(await fs.readFile(f.path), raw);
    const [sidecar] = await copies(f.dir);
    assert.deepEqual(await fs.readFile(join(f.dir, sidecar)), raw);
  } finally { release(); }
  await enqueue;
  assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), [entry]);
});
for (const blocked of [false, true]) {
  test(`malformed JSON diagnostics exclude file contents when quarantine ${blocked ? "fails" : "succeeds"}`, async (t) => {
    const sentinel = "UP06s9Q";
    // This short, unique payload is included verbatim in Node's parser error.
    assert.throws(() => JSON.parse(sentinel), (error) => String(error).includes(sentinel));
    const raw = Buffer.from(sentinel);
    const f = await fixture(t, raw);
    const ioError = Object.assign(new Error(`EACCES: preservation denied for ${f.path}`), { code: "EACCES" });
    if (blocked) {
      await patchFs(t, "open", (original, path, ...args) => {
        if (String(path).includes(".corrupt-")) throw ioError;
        return original(path, ...args);
      });
    }
    const outbox = f.create();
    if (blocked) {
      for (const operation of [
        () => outbox.enqueue(entry, () => null),
        () => outbox.flush(host([])),
        () => outbox.dropSession(entry.sessionId),
      ]) {
        await assert.rejects(operation(), (error) => {
          assert.equal(String(error).includes(sentinel), false);
          assert.equal(error.message.includes(sentinel), false);
          assert.equal(String(error.cause).includes(sentinel), false);
          assert.equal(error.cause, ioError);
          return /outbox.*blocked/i.test(String(error));
        });
      }
      assert.deepEqual(await fs.readFile(f.path), raw);
      assert.ok(f.logs.some((row) => row[2]?.error === String(ioError)));
    } else {
      await outbox.enqueue(entry, () => null);
      const [sidecar] = await copies(f.dir);
      assert.deepEqual(await fs.readFile(join(f.dir, sidecar)), raw);
    }
    assert.equal(JSON.stringify(f.logs).includes(sentinel), false);
    assert.ok(f.logs.length > 0);
    assert.equal(f.logs[0][2].reason, "invalid JSON");
  });
}