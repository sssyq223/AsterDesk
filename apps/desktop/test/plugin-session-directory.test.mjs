import assert from "node:assert/strict";
import { mkdir, mkdtemp, lstat, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");
const source = readFileSync(new URL("../electron/main/services/plugin-session-directory.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "session-directory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = {
    dir, project: join(dir, "project"), allowed: true, available: true, calls: [], stats: 0,
    afterCall() {}, afterStat() {}, create: true,
  };
  f.host = { isAvailable: () => f.available, async call(method, params, timeout) {
    f.calls.push({ method, params, timeout });
    let result;
    if (method === "session.get") {
      result = { session: f.missing ? null : { id: f.summaryId ?? params.id, projectPath: f.project } };
    } else {
      assert.equal(method, "session.ensureScratchDirectory");
      const target = join(dir, "scratch", params.sessionId);
      if (f.create) await mkdir(target, { recursive: true });
      result = { path: f.resultPath === undefined ? target : f.resultPath };
    }
    await f.afterCall(method, f.calls.filter(c => c.method === method).length);
    return result;
  } };
  const getHost = () => f.host;
  f.selection = createVisibleSession(getHost, () => f.allowed);
  f.selection.set({ sessionId: "ui-session" });
  const exports = {};
  const modules = {
    "node:path": path,
    "node:fs/promises": { async lstat(target) {
      const result = await lstat(target);
      await f.afterStat(++f.stats);
      return result;
    } },
  };
  new Function("require", "exports", code)(name => {
    assert.ok(name in modules, name);
    return modules[name];
  }, exports);
  f.read = exports.createPluginSessionDirectory({
    dataDir: dir, getHost, pluginSession: f.selection,
    pluginActiveInProject: (id, project) => id === "demo.plugin" && f.allowed && project === f.project,
  });
  f.ensureCalls = () => f.calls.filter(c => c.method === "session.ensureScratchDirectory");
  return f;
}

test("UI selection discovers project or temporary scratch through Rust, without a tool binding/history grant", async t => {
  const f = await fixture(t);
  for (const project of [f.project, null]) {
    f.project = project;
    assert.deepEqual(await f.read("demo.plugin"), {
      sessionId: "ui-session", projectPath: project, path: join(f.dir, "scratch", "ui-session"),
    });
    assert.deepEqual(f.ensureCalls().at(-1), {
      method: "session.ensureScratchDirectory", params: { sessionId: "ui-session", projectPath: project }, timeout: 5000,
    });
  }
  f.selection.set({ sessionId: "next-ui-session" });
  assert.equal((await f.read("demo.plugin")).sessionId, "next-ui-session");
  assert.ok(f.calls.filter(c => c.method === "session.get").every(c => c.params.summaryOnly === true));
});

test("missing UI/host, unavailable host, unsafe IDs, remote sessions and denied scopes never ensure", async t => {
  const cases = [
    f => f.selection.set(null), f => { f.host = null; }, f => { f.available = false; },
    f => { f.allowed = false; }, f => { f.project = "remote-project:host/root"; },
    f => { f.missing = true; }, f => { f.summaryId = "other"; },
    ...["../escape", "a/b", "a\\b", "CON", "nul", "COM1", "LPT9", "a".repeat(129)].map(sessionId => f => {
      // The real selection setter rejects excessive lengths itself.
      f.selection.snapshot = () => ({ sessionId });
    }),
  ];
  for (const change of cases) {
    const f = await fixture(t);
    change(f);
    assert.equal(await f.read("demo.plugin"), null);
    assert.deepEqual(f.ensureCalls(), []);
  }
});

test("selection identity, host instance/availability and scope are rechecked after each RPC await", async t => {
  for (const [method, count] of [["session.get", 1], ["session.get", 2], ["session.ensureScratchDirectory", 1], ["session.get", 3]]) {
    for (const mutate of [
      f => { f.selection.set({ sessionId: "b" }); f.selection.set({ sessionId: "ui-session" }); },
      f => { f.host = { ...f.host }; }, f => { f.available = false; }, f => { f.allowed = false; },
    ]) {
      const f = await fixture(t);
      f.afterCall = (name, n) => { if (method === name && n === count) mutate(f); };
      assert.equal(await f.read("demo.plugin"), null, `${method} ${count}`);
      if (method === "session.get" && count < 3) assert.deepEqual(f.ensureCalls(), []);
    }
  }
});

test("filesystem await checkpoints reject stale selection, host and scope", async t => {
  for (const checkpoint of [1, 2]) {
    for (const mutate of [
      f => f.selection.set({ sessionId: "other" }), f => { f.host = { ...f.host }; },
      f => { f.allowed = false; }, f => { f.available = false; },
    ]) {
      const f = await fixture(t);
      f.afterStat = n => { if (n === checkpoint) mutate(f); };
      assert.equal(await f.read("demo.plugin"), null);
    }
  }
});

test("moved/deleted sessions after ensure do not disclose a stale directory", async t => {
  for (const mutate of [f => { f.project = null; }, f => { f.missing = true; }]) {
    const f = await fixture(t);
    f.afterCall = method => { if (method === "session.ensureScratchDirectory") mutate(f); };
    assert.equal(await f.read("demo.plugin"), null);
  }
});

test("untrusted Rust paths and absent/non-directory entries are rejected; Main never creates scratch", async t => {
  for (const value of [null, 42, "relative", "outside", "nested", "missing", "parent-file", "child-file"]) {
    const f = await fixture(t);
    f.create = false;
    if (value === "parent-file") await writeFile(join(f.dir, "scratch"), "file");
    else if (value === "child-file") {
      await mkdir(join(f.dir, "scratch"));
      await writeFile(join(f.dir, "scratch", "ui-session"), "file");
    }
    f.resultPath = value === "outside" ? join(f.dir, "ui-session") :
      value === "nested" ? join(f.dir, "scratch", "nested", "ui-session") :
      ["missing", "parent-file", "child-file"].includes(value) ? undefined : value;
    assert.equal(await f.read("demo.plugin"), null, String(value));
    if (!["parent-file", "child-file"].includes(value)) {
      await assert.rejects(lstat(join(f.dir, "scratch")), { code: "ENOENT" });
    }
  }
});

test("scratch parent and child links/junctions are not followed", async t => {
  for (const parent of [true, false]) {
    const f = await fixture(t);
    f.create = false;
    const outside = join(f.dir, "outside");
    await mkdir(outside);
    const base = join(f.dir, "scratch");
    if (!parent) await mkdir(base);
    await symlink(outside, parent ? base : join(base, "ui-session"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(await f.read("demo.plugin"), null);
    await assert.rejects(lstat(join(outside, "ui-session")), { code: "ENOENT" });
  }
});

test("unexpected host and filesystem errors remain observable", async t => {
  const f = await fixture(t);
  f.afterCall = () => { throw new Error("host failed"); };
  await assert.rejects(f.read("demo.plugin"), /host failed/);
  f.afterCall = () => {};
  f.afterStat = () => { throw Object.assign(new Error("stat failed"), { code: "EACCES" }); };
  await assert.rejects(f.read("demo.plugin"), { code: "EACCES" });
});
