import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "desktop-read-scope-"));
process.env.ASTERDESK_DATA_DIR = join(scratch, "data");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { isActiveInProject } = await import("@asterdesk/shared");
process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));

const targetedReads = [
  ["session/get", (id) => [id]],
  ["session/get", (id) => [{ id }]],
  ["session/listRevisions", (id) => [{ sessionId: id, rootUserId: "root" }]],
  ["session/getScratchPath", (id) => [{ sessionId: id }]],
];

async function fixture(t, options = {}) {
  const id = `test.scope.${crypto.randomUUID()}`;
  const dir = mkdtempSync(join(scratch, "plugin-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "1.0.0", main: "main.js",
    permissions: ["desktop.control", "agent.tool.register"],
  }));
  writeFileSync(join(dir, "main.js"), `module.exports = {
    onLoad: async () => pi.agent.registerTool({
      name: "read_session", description: "Read a session", risk: "low",
      schema: { type: "object" }, execute: (input) => pi.desktop.invoke(input),
    }),
    onPanelInvoke: (channel, input) => pi.desktop.invoke(input),
  };`);
  const calls = [];
  const lookups = [];
  const audit = [];
  const snapshots = [];
  const projects = new Map([["own", "C:/work/allowed"], ["cold", "c:/WORK/allowed/child"],
    ["foreign", "C:/work/private"], ["unassigned", null]]);
  let scope = { mode: "projects", projects: ["C:/work/allowed"] };
  const runtime = new PluginRuntime({
    hostEntry: join(here, "../electron/main/plugin-host-process.mjs"),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: (message) => { if (child.connected) child.send(message); },
        onMessage: (handler) => child.on("message", handler),
        onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
    getWorkspacePath: () => "C:/work/allowed",
    // Deliberately wrong: a live runtime cache must never authorize reads.
    getWorkspacePathForSession: () => "C:/work/allowed",
    pluginActiveInProject: (_id, path) => isActiveInProject({ enabled: true, scope }, path),
    resolveSessionProjectPath: async (id) => {
      lookups.push(id);
      return projects.get(id) ?? null;
    },
    resolveSessionProjectPaths: async () => {
      snapshots.push(new Map(projects));
      return snapshots.at(-1);
    },
    desktopControl: {
      operations: ["session/list", ...new Set(targetedReads.map(([op]) => op))]
        .map((id) => ({ id, channel: id, description: id, risk: "read" })),
      invoke: async (input) => {
        calls.push(input);
        if (input.operation === "session/list") {
          return { sessions: [...projects].map(([id, projectPath]) => ({ id, projectPath, title: id })) };
        }
        return { text: "authorized session content" };
      },
    },
    audit: (entry) => audit.push(entry),
    ...options,
  });
  t.after(async () => { await runtime.unload(id); });
  await runtime.loadFromPath(dir, ["desktop.control", "agent.tool.register"]);
  return {
    runtime, projects, calls, lookups, snapshots, audit,
    setScope: (value) => { scope = value; },
    invoke: (operation, args = []) => runtime.invokePanelBridge(id, "read", { operation, args }),
    tool: runtime.getTools().find((entry) => entry.name === "read_session"),
  };
}

test("project-scoped desktop reads list then open only durable in-scope sessions", async (t) => {
  const f = await fixture(t);
  const listed = await f.invoke("session/list");
  assert.deepEqual(listed.sessions.map(({ id }) => id), ["own", "cold"]);
  for (const [operation, args] of targetedReads) {
    assert.deepEqual(await f.invoke(operation, args("cold")), { text: "authorized session content" });
    for (const id of ["foreign", "unassigned", "missing"]) {
      const before = f.calls.length;
      await assert.rejects(f.invoke(operation, args(id)), (error) => {
        assert.equal(error.code, "PERMISSION_DENIED");
        assert.doesNotMatch(error.message, /private|foreign|unassigned|missing/);
        return true;
      });
      assert.equal(f.calls.length, before, "denied reads must not reach the controller");
    }
  }
  assert.ok(f.lookups.includes("cold"), "cold sessions use durable metadata");
  assert.ok(f.audit.some((entry) => entry.ok === false && entry.errorCode === "PERMISSION_DENIED"));
});

test("global plugins retain existing session reads without metadata lookups", async (t) => {
  const f = await fixture(t);
  f.setScope({ mode: "global", projects: [] });
  assert.equal((await f.invoke("session/list")).sessions.length, 4);
  for (const [operation, args] of targetedReads) await f.invoke(operation, args("foreign"));
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.snapshots, []);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("target parsing follows each handler, not an attacker-controlled alternative id", async (t) => {
  const f = await fixture(t);
  for (const [operation, args] of [
    ["session/get", [{ id: "foreign", sessionId: "own" }]],
    ["session/listRevisions", [{ sessionId: "foreign", id: "own" }]],
    ["session/getScratchPath", [{ sessionId: "foreign", id: "own" }]],
    ["session/get", [{}]],
  ]) {
    await assert.rejects(f.invoke(operation, args), { code: "PERMISSION_DENIED" });
  }
  assert.deepEqual(f.calls, []);
});

test("scope and durable project changes while a read is pending cannot leak the result", async (t) => {
  for (const operation of ["session/get", "session/list"]) {
    const f = await fixture(t);
    const entered = deferred();
    const release = deferred();
    f.runtime.setServices({ desktopControl: {
      operations: [{ id: operation, risk: "read", description: operation, channel: operation }],
      invoke: async () => { entered.resolve(); return release.promise; },
    } });
    const reading = f.invoke(operation, operation === "session/get" ? ["own"] : []);
    await entered.promise;
    f.setScope({ mode: "projects", projects: ["C:/other"] });
    release.resolve(operation === "session/list"
      ? { sessions: [{ id: "own", projectPath: "C:/work/allowed" }] }
      : { secret: "old scope content" });
    if (operation === "session/list") assert.deepEqual(await reading, { sessions: [] });
    else await assert.rejects(reading, { code: "PERMISSION_DENIED" });
  }
  const f = await fixture(t);
  f.runtime.setServices({ desktopControl: {
    operations: [{ id: "session/get", risk: "read" }],
    invoke: async () => { f.projects.set("own", "C:/work/private"); return { secret: "moved" }; },
  } });
  await assert.rejects(f.invoke("session/get", ["own"]), { code: "PERMISSION_DENIED" });
});

test("metadata resolution rechecks scope and cancellation before dispatch", async (t) => {
  const f = await fixture(t);
  f.runtime.setServices({ resolveSessionProjectPath: async () => {
    f.setScope({ mode: "projects", projects: [] });
    return "C:/work/allowed";
  } });
  await assert.rejects(f.invoke("session/get", ["own"]), { code: "PERMISSION_DENIED" });
  assert.deepEqual(f.calls, []);

  const aborted = await fixture(t);
  const entered = deferred();
  const release = deferred();
  const controller = new AbortController();
  aborted.runtime.setServices({ resolveSessionProjectPath: async () => {
    entered.resolve();
    return release.promise;
  } });
  const reading = aborted.tool.execute({ operation: "session/get", args: ["own"] },
    { sessionId: "own", signal: controller.signal });
  const rejected = assert.rejects(reading);
  await entered.promise;
  controller.abort();
  release.resolve("C:/work/allowed");
  await rejected;
  // Drain host-side continuations, without a timer or an arbitrary sleep.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(aborted.calls, []);
});

test("restricted reads fail closed on unavailable metadata without leaking host errors", async (t) => {
  const f = await fixture(t);
  f.runtime.setServices({ resolveSessionProjectPath: async () => {
    throw new Error("private project metadata at C:/secret");
  } });
  await assert.rejects(f.invoke("session/get", ["foreign"]), (error) => {
    assert.equal(error.code, "PERMISSION_DENIED");
    assert.doesNotMatch(error.message, /secret|metadata|foreign/);
    return true;
  });
  f.runtime.setServices({ resolveSessionProjectPath: undefined });
  await assert.rejects(f.invoke("session/get", ["own"]), { code: "PERMISSION_DENIED" });
  assert.deepEqual(f.calls, []);
});
test("the reviewed session read catalog stays covered without scoping import scans or mutations", async (t) => {
  const { IPC } = await import("@asterdesk/shared");
  const { createMcpControlOperations } = await import("../electron/main/mcp-control.ts");
  const operations = createMcpControlOperations(IPC.invoke);
  assert.deepEqual(operations.filter(({ id, risk }) => id.startsWith("session/") && risk === "read")
    .map(({ id }) => id).sort(),
    ["session/list", "session/get", "session/listRevisions", "session/getScratchPath", "session/importScan"].sort());
  const f = await fixture(t);
  f.runtime.setServices({
    resolveSessionProjectPath: async () => { assert.fail("non-target operations must not resolve sessions"); },
  });
  for (const operation of ["session/create", "session/rename", "session/importScan", "fs/read", "agent/getStatus"]) {
    assert.deepEqual(await f.invoke(operation, [{ sessionId: "foreign" }]), { text: "authorized session content" });
  }
});

test("durable project resolver requests summaries and rejects stale or mismatched hosts", async () => {
  const { createPluginSessionProjectResolver } = await import("../electron/main/plugin-desktop-session-scope.ts");
  const calls = [];
  let session = { id: "cold", projectPath: " C:/work/allowed " };
  let current;
  const host = { call: async (...args) => { calls.push(args); return { session }; } };
  current = host;
  const resolve = createPluginSessionProjectResolver(() => current);
  assert.equal(await resolve("cold"), "C:/work/allowed");
  assert.deepEqual(calls, [["session.get", { id: "cold", summaryOnly: true }]]);
  session = null;
  assert.equal(await resolve("cold"), null);
  session = { id: "cold" };
  assert.equal(await resolve("cold"), null);
  session = { id: "another", projectPath: "C:/work/allowed" };
  await assert.rejects(resolve("cold"), { code: "PERMISSION_DENIED" });
  current = null;
  await assert.rejects(resolve("cold"), { code: "PERMISSION_DENIED" });
  current = { call: async () => { current = host; return { session: { id: "cold", projectPath: "C:/work/allowed" } }; } };
  await assert.rejects(resolve("cold"), { code: "PERMISSION_DENIED" });
});

test("list filtering trusts durable metadata rather than projected project paths", async (t) => {
  const f = await fixture(t);
  f.runtime.setServices({ desktopControl: {
    operations: [{ id: "session/list", risk: "read" }],
    invoke: async () => ({ sessions: [
      { id: "foreign", projectPath: "C:/work/allowed" },
      { id: "cold", projectPath: "C:/private" },
      { id: "missing", projectPath: "C:/work/allowed" },
      { title: "no identity", projectPath: "C:/work/allowed" },
    ] }),
  } });
  assert.deepEqual((await f.invoke("session/list")).sessions, [{ id: "cold", projectPath: "C:/private" }]);
});
test("backend failures after scope revocation do not expose foreign metadata", async (t) => {
  const f = await fixture(t);
  f.runtime.setServices({ desktopControl: {
    operations: [{ id: "session/get", risk: "read" }],
    invoke: async () => {
      f.setScope({ mode: "projects", projects: [] });
      throw new Error("private session transcript path");
    },
  } });
  await assert.rejects(f.invoke("session/get", ["own"]), (error) => {
    assert.equal(error.code, "PERMISSION_DENIED");
    assert.doesNotMatch(error.message, /private|transcript/);
    return true;
  });
});
test("list authorization uses one final durable snapshot when an earlier row moves during resolution", async (t) => {
  const f = await fixture(t);
  const entered = deferred();
  const release = deferred();
  let singleCalls = 0;
  let batchCalls = 0;
  f.runtime.setServices({
    desktopControl: {
      operations: [{ id: "session/list", risk: "read" }],
      invoke: async () => ({ sessions: [
        { id: "own", projectPath: "C:/work/allowed" },
        { id: "cold", projectPath: "C:/work/allowed" },
      ], total: 2, cursor: "preserved" }),
    },
    resolveSessionProjectPath: async (id) => {
      singleCalls++;
      const path = f.projects.get(id);
      if (id === "cold") { entered.resolve(); await release.promise; }
      return path;
    },
    resolveSessionProjectPaths: async () => {
      batchCalls++;
      entered.resolve();
      await release.promise;
      return new Map(f.projects);
    },
  });
  const reading = f.invoke("session/list");
  await entered.promise;
  f.projects.set("own", "C:/work/private");
  release.resolve();
  assert.deepEqual(await reading, {
    sessions: [{ id: "cold", projectPath: "C:/work/allowed" }], total: 2, cursor: "preserved",
  });
  assert.equal(singleCalls, 0);
  assert.equal(batchCalls, 1);
});
test("production batch resolver wiring uses one validated Host session.list snapshot", async (t) => {
  const { createPluginSessionProjectPathsResolver } = await import("../electron/main/plugin-desktop-session-scope.ts");
  const source = readFileSync(new URL("../electron/main/services/plugin-services.ts", import.meta.url), "utf8");
  assert.match(source, /resolveSessionProjectPaths:\s*createPluginSessionProjectPathsResolver\(getHost\)/);
  const calls = [];
  const host = { call: async (...args) => {
    calls.push(args);
    return { sessions: [
      { id: "own", projectPath: " C:/work/allowed " },
      { id: "cold", projectPath: "C:/work/allowed/child" },
      { id: "foreign", projectPath: "C:/work/private" },
      { id: "unassigned" },
    ] };
  } };
  const resolver = createPluginSessionProjectPathsResolver(() => host);
  const paths = await resolver();
  assert.deepEqual([...paths], [
    ["own", "C:/work/allowed"], ["cold", "C:/work/allowed/child"],
    ["foreign", "C:/work/private"], ["unassigned", null],
  ]);
  assert.deepEqual(calls, [["session.list"]]);
  const f = await fixture(t);
  calls.length = 0;
  f.runtime.setServices({ resolveSessionProjectPaths: resolver });
  assert.deepEqual((await f.invoke("session/list")).sessions.map(({ id }) => id), ["own", "cold"]);
  assert.deepEqual(calls, [["session.list"]]);
  assert.deepEqual(f.lookups, [], "list must never fall back to serial targeted reads");

  for (const result of [null, {}, { sessions: null }, { sessions: [null] },
    { sessions: [{ id: "" }] }, { sessions: [{ id: "a", projectPath: 5 }] },
    { sessions: [{ id: "a" }, { id: "a" }] }]) {
    const invalid = createPluginSessionProjectPathsResolver(() => ({ call: async () => result }));
    await assert.rejects(invalid(), { code: "PERMISSION_DENIED" });
  }
  await assert.rejects(createPluginSessionProjectPathsResolver(() => null)(), { code: "PERMISSION_DENIED" });
  let current = { call: async () => { current = host; return { sessions: [] }; } };
  await assert.rejects(createPluginSessionProjectPathsResolver(() => current)(), { code: "PERMISSION_DENIED" });
});

test("restricted lists fail closed without a durable batch snapshot and sanitize failures", async (t) => {
  const f = await fixture(t);
  f.runtime.setServices({ resolveSessionProjectPaths: undefined });
  await assert.rejects(f.invoke("session/list"), { code: "PERMISSION_DENIED" });
  f.runtime.setServices({ resolveSessionProjectPaths: async () => {
    throw new Error("C:/private/session-metadata");
  } });
  await assert.rejects(f.invoke("session/list"), (error) => {
    assert.equal(error.code, "PERMISSION_DENIED");
    assert.doesNotMatch(error.message, /private|metadata/);
    return true;
  });
  assert.deepEqual(f.lookups, []);
  f.setScope({ mode: "global", projects: [] });
  assert.equal((await f.invoke("session/list")).sessions.length, 4);
});

test("batch snapshot completion observes current activation scope", async (t) => {
  for (const scope of [{ mode: "projects", projects: [] }, { mode: "global", projects: [] }]) {
    const f = await fixture(t);
    const entered = deferred();
    const release = deferred();
    f.runtime.setServices({ resolveSessionProjectPaths: async () => {
      entered.resolve();
      await release.promise;
      return new Map(f.projects);
    } });
    const reading = f.invoke("session/list");
    await entered.promise;
    f.setScope(scope);
    release.resolve();
    assert.equal((await reading).sessions.length, scope.mode === "global" ? 4 : 0);
  }
});

test("cancellation while the durable list snapshot is pending rejects the read", async (t) => {
  const f = await fixture(t);
  const entered = deferred();
  const release = deferred();
  const controller = new AbortController();
  f.runtime.setServices({ resolveSessionProjectPaths: async () => {
    entered.resolve();
    await release.promise;
    return new Map(f.projects);
  } });
  const reading = f.tool.execute({ operation: "session/list", args: [] },
    { sessionId: "own", signal: controller.signal });
  const rejected = assert.rejects(reading);
  await entered.promise;
  controller.abort();
  release.resolve();
  await rejected;
});