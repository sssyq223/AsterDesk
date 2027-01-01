import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rm } from "node:fs/promises";
import { HostProcess } from "@asterdesk/host-runtime";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => child.connected && child.send(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writePlugin({ id, permissions, main, sessionSources = [{ id: "legacy" }] }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      contributes: { sessionSources },
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

async function runCommand(runtime, id) {
  const command = runtime.getCommands().find((entry) => entry.id === id);
  assert.ok(command, `command not registered: ${id}`);
  await command.run();
}

test("plugin session API enforces own permissions and declared sources", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      list: async (pluginId, input) => {
        calls.push(["list", pluginId, input]);
        return { items: [] };
      },
      get: async () => ({ sessionId: "s1" }),
      listMessages: async () => ({ items: [] }),
      import: async (pluginId, input) => {
        calls.push(["import", pluginId, input]);
        return { sessionId: "host-generated", imported: true, skipped: false };
      },
      importBatch: async () => ({ results: [], imported: 0, skipped: 0, failed: 0 }),
      rename: async () => ({ updated: true }),
      delete: async () => ({ deleted: true }),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });

  const dir = writePlugin({
    id: "demo.session",
    permissions: ["session.import", "session.read.own"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "exercise",
            title: "Exercise",
            run: async () => {
              await pi.session.import({
                source: "legacy",
                externalId: "external-1",
                title: "Imported",
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:01Z",
                messages: [{ role: "user", content: "hello", createdAt: "2026-01-01T00:00:00Z" }]
              });
              await pi.session.list({ source: "legacy" });
              try { await pi.session.list({ source: "undeclared" }); }
              catch (error) { await pi.ui.showToast("source:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import", "session.read.own"]);
  await runCommand(runtime, "exercise");
  assert.equal(calls[0][0], "import");
  assert.equal(calls[0][1], "demo.session");
  assert.equal(calls[0][2].sourceLabel, "legacy");
  assert.deepEqual(calls[1], ["list", "demo.session", { source: "legacy" }]);
  assert.match(runtime.drainToasts().at(-1) ?? "", /source:PERMISSION_DENIED/);
});

test("plugin session payload validation rejects invalid roles before host dispatch", async (t) => {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      import: async () => {
        throw new Error("host should not receive invalid input");
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.invalid-session",
    permissions: ["session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "invalid",
            title: "Invalid",
            run: async () => {
              try {
                await pi.session.import({
                  source: "legacy",
                  externalId: "bad",
                  title: "Bad",
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:01Z",
                  messages: [{ role: "system", content: "no", createdAt: "2026-01-01T00:00:00Z" }]
                });
              } catch (error) { await pi.ui.showToast(error.code); }
              try { await pi.session.import("not-an-object"); }
              catch (error) { await pi.ui.showToast("shape:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import"]);
  await runCommand(runtime, "invalid");
  assert.deepEqual(runtime.drainToasts(), ["INVALID_PARAMS", "shape:INVALID_PARAMS"]);
});

test("plugin can explicitly create a project id and import into it", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    project: {
      create: async (pluginId, input) => {
        calls.push(["project", pluginId, input]);
        return { projectId: 7, path: input.path, name: "Imported project" };
      },
    },
    session: {
      import: async (pluginId, input) => {
        calls.push(["import", pluginId, input]);
        return { sessionId: "bound-session", imported: true, skipped: false };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.project-import",
    permissions: ["project.create", "session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "bind",
            title: "Bind",
            run: async () => {
              const project = await pi.project.create({ path: "/tmp/imported-project" });
              await pi.session.import({
                source: "legacy",
                externalId: "bound-1",
                title: "Bound",
                projectId: project.projectId,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:01Z",
                messages: [{ role: "user", content: "hello", createdAt: "2026-01-01T00:00:00Z" }]
              });
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["project.create", "session.import"]);
  await runCommand(runtime, "bind");
  assert.deepEqual(calls.map(([kind, pluginId, input]) => [kind, pluginId, input.path ?? input.projectId]), [
    ["project", "demo.project-import", "/tmp/imported-project"],
    ["import", "demo.project-import", 7],
  ]);
});

test("project binding requires the project permission", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    project: {
      create: async () => calls.push("project"),
    },
    session: {
      import: async () => calls.push("import"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.project-permission",
    permissions: ["session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "denied",
            title: "Denied",
            run: async () => {
              try { await pi.project.create({ path: "/tmp/project" }); }
              catch (error) { await pi.ui.showToast("create:" + error.code); }
              try {
                await pi.session.import({
                  source: "legacy",
                  externalId: "bound-1",
                  title: "Bound",
                  projectId: 7,
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:01Z",
                  messages: [{ role: "user", content: "hello", createdAt: "2026-01-01T00:00:00Z" }]
                });
              } catch (error) { await pi.ui.showToast("import:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import"]);
  await runCommand(runtime, "denied");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "create:PERMISSION_DENIED",
    "import:PERMISSION_DENIED",
  ]);
});

test("plugin session read, update, and delete permissions are independent", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      list: async () => calls.push("list"),
      rename: async () => calls.push("rename"),
      delete: async () => calls.push("delete"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.session-permissions",
    permissions: ["session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "permissions",
            title: "Permissions",
            run: async () => {
              for (const [name, call] of [
                ["read", () => pi.session.list()],
                ["update", () => pi.session.rename({ sessionId: "s1", title: "Renamed" })],
                ["delete", () => pi.session.delete({ sessionId: "s1" })]
              ]) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import"]);
  await runCommand(runtime, "permissions");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "read:PERMISSION_DENIED",
    "update:PERMISSION_DENIED",
    "delete:PERMISSION_DENIED",
  ]);
});

test("plugin usage listTurns requires usage.read and forwards the plugin id", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    usage: {
      listTurns: async (pluginId, input) => {
        calls.push(["listTurns", pluginId, input]);
        return { turns: [{ turnId: "t2", inputTokens: 100 }], nextCursor: null };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.usage",
    permissions: ["usage.read"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "read-usage",
            title: "Read usage",
            run: async () => {
              const page = await pi.usage.listTurns({ fromMs: 1, toMs: 2, limit: 7 });
              await pi.ui.showToast("rows:" + page.turns.length);
              await pi.usage.listTurns({ limit: 5, projectId: 3, sessionId: "s2", cursor: "abc" });
              for (const [name, call] of [
                ["badWindow", () => pi.usage.listTurns({ fromMs: 0, toMs: 1 + 365 * 86400000 })],
                ["badOrder", () => pi.usage.listTurns({ fromMs: 10, toMs: 1 })],
                ["badFromOnly", () => pi.usage.listTurns({ fromMs: 0 })],
                ["badLimit", () => pi.usage.listTurns({ limit: 0 })],
                ["badProject", () => pi.usage.listTurns({ projectId: "seven" })],
                ["badFrom", () => pi.usage.listTurns({ fromMs: -1 })]
              ]) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["usage.read"]);
  await runCommand(runtime, "read-usage");
  // Authorized calls forward with the plugin id and only the normalized fields.
  assert.deepEqual(calls, [
    ["listTurns", "demo.usage", { fromMs: 1, toMs: 2, limit: 7 }],
    ["listTurns", "demo.usage", { limit: 5, projectId: 3, sessionId: "s2", cursor: "abc" }],
  ]);
  assert.deepEqual(runtime.drainToasts(), [
    "rows:1",
    "badWindow:INVALID_PARAMS",
    "badOrder:INVALID_PARAMS",
    "badFromOnly:INVALID_PARAMS",
    "badLimit:INVALID_PARAMS",
    "badProject:INVALID_PARAMS",
    "badFrom:INVALID_PARAMS",
  ]);
});

test("plugin usage listTurns is refused without the usage.read permission", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    usage: {
      listTurns: async () => calls.push("listTurns"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.usage-denied",
    permissions: ["session.read.own"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "peek",
            title: "Peek",
            run: async () => {
              try { await pi.usage.listTurns(); }
              catch (error) { await pi.ui.showToast("listTurns:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.read.own"]);
  await runCommand(runtime, "peek");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), ["listTurns:PERMISSION_DENIED"]);
});

const historyGrants = ["session.read.history", "session.update.all", "session.delete.all"];
const ownGrants = ["session.read.own", "session.update.own", "session.delete.own"];
const sessionId = "desktop";
const message = { id: "m", role: "user", content: "private-text", createdAt: "2026-01-01T00:00:00Z" };
const historyCalls = [
  ["list", { limit: 2, source: "foreign" }], ["get", { sessionId }], ["listMessages", { sessionId, order: "desc" }],
  ["rename", { sessionId, title: "private-title" }], ["appendMessage", { sessionId, message }],
  ["replaceMessages", { sessionId, messages: [message] }],
  ["delete", { sessionId, mode: "trash" }], ["delete", { sessionId, mode: "purge" }],
  ["deleteMessage", { sessionId, messageId: "m" }], ["truncateFrom", { sessionId, keepCount: 0 }],
  ["truncateFrom", { sessionId, fromMessageId: "m" }],
];

// Drive the real process bridge; only the host services are substituted.
async function sessionPlugin(t, permissions, commands, services = {}, grants = permissions) {
  const calls = [];
  const audit = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry, spawnProcess: forkPluginProcess,
    audit: (entry) => audit.push(entry),
    session: Object.fromEntries(historyCalls.map(([api]) => [api, async (id, input) => {
      calls.push([api, id, input]);
      return { receipt: api };
    }])),
    ...services,
  });
  const id = "demo.history";
  const dir = writePlugin({
    id, permissions,
    main: `module.exports = { async onLoad() {
      for (const [id, calls] of Object.entries(${JSON.stringify(commands)})) {
        await pi.commands.register({ id, title: id, run: async () => {
          const answers = [];
          for (const [api, input] of calls) {
            try {
              const result = await pi.session[api](input);
              answers.push(result?.receipt ?? "ok");
            } catch (error) { answers.push(error.code); }
          }
          await pi.ui.showToast(answers.join(","));
        }});
      }
    } };`,
  });
  t.after(() => runtime.unload(id));
  await runtime.loadFromPath(dir, grants === null ? undefined : grants);
  return { runtime, id, calls, audit, run: async (command) => {
    await runCommand(runtime, command);
    return runtime.drainToasts().at(-1).split(",");
  } };
}

const denied = "PERMISSION_DENIED";
const globalSession = { isPluginGloballyActive: (id) => id === "demo.history" };

const { createPluginAutoTitle, hasTitlePlugin } = await import("../electron/main/services/plugin-auto-title.ts");
const { invalidatePluginSessionScope } = await import("../electron/main/plugin-session-access.ts");
const titleGrant = "session.autoTitle";
const titleCalls = [["getAutoTitleContext", { sessionId }], ["setAutoTitle", { sessionId, expectedTitle: "Old", title: "New" }]];

test("only reviewed auto-title grants reach the process APIs; panels and general history are independent", async t => {
  for (const [permissions, grants] of [[[titleGrant], null], [historyGrants, historyGrants], [[titleGrant], []]]) {
    const plugin = await sessionPlugin(t, permissions, { title: titleCalls }, { autoTitle: assert.fail }, grants);
    assert.deepEqual(await plugin.run("title"), [denied, denied]);
  }
  const inputs = [];
  const valid = { sessionId, expectedTitle: " old ", title: "🌙".repeat(80), pluginId: "fake", projectPath: "/fake", scope: "all" };
  const plugin = await sessionPlugin(t, [titleGrant], {
    try: [["getAutoTitleContext", valid], ["setAutoTitle", valid], ["getActive"], ["rename", valid], ["list"]],
    bad: [["getAutoTitleContext", {}], ...[" ", "a\nb", "🌙".repeat(81)].map(title => ["setAutoTitle", { ...valid, title }])],
  }, { autoTitle: async (caller, input) => { inputs.push([caller, input]); return null; } });
  assert.deepEqual(await plugin.run("try"), ["ok", "ok", denied, denied, denied]);
  assert.deepEqual(await plugin.run("bad"), ["INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "LIMIT_EXCEEDED"]);
  assert.deepEqual(inputs, [[plugin.id, { sessionId }], [plugin.id, { sessionId, expectedTitle: valid.expectedTitle, title: valid.title }]]);
  assert.ok(!JSON.stringify(plugin.audit).includes(valid.title));
  for (const [method, args] of titleCalls) {
    await assert.rejects(plugin.runtime.invokePanelBridge(plugin.id, `session.${method}`, args), { code: "UNSUPPORTED" });
  }
});

test("auto-title broker drops stale first-turn text and rechecks grants after waiting for the lock", async t => {
  const scopes = new Map([["demo.history", { mode: "projects", projects: ["/inside"] }]]);
  let path = "/outside", busy = false, pending = 0, released = 0, onLock, onRead;
  const calls = [];
  const host = { async call(method, args) {
    if (method === "session.get") return { session: { id: args.id, projectPath: path } };
    calls.push(method);
    assert.equal(args.projectPath, "/inside/child");
    onRead?.();
    return { sessionId, expectedTitle: "Old", userPrompt: "private" };
  } };
  const autoTitle = createPluginAutoTitle({ getHost: () => host, scopes, busy: () => busy,
    acquire: async () => { onLock?.(); return () => released++; }, notify: assert.fail,
    outbox: { assertRecoveryReady: async () => {}, size: () => pending, flush: async () => {} },
  });
  const { runtime, id, run } = await sessionPlugin(t, [titleGrant], { read: titleCalls.slice(0, 1), write: titleCalls.slice(1) }, { autoTitle });
  assert.equal(hasTitlePlugin(runtime, scopes, path), false);
  assert.deepEqual(await run("read"), ["ok"]);
  assert.deepEqual(await run("write"), ["ok"]);
  assert.deepEqual(calls, []);
  path = "/inside/child";
  assert.equal(hasTitlePlugin(runtime, scopes, path), true);
  busy = true;
  assert.deepEqual(await run("write"), ["TURN_RUNNING"]);
  busy = false;
  pending = 1;
  assert.deepEqual(await run("write"), ["CONFLICT"]);
  pending = 0;
  const loaded = runtime.getLoaded(id);
  onRead = () => invalidatePluginSessionScope(loaded);
  assert.deepEqual(await run("read"), [denied]);
  onLock = () => loaded.permissions.delete(titleGrant);
  assert.deepEqual(await run("write"), [denied]);
  assert.deepEqual(calls, ["plugin.session.autoTitleContext"]);
  assert.equal(released, 5);
  assert.equal(hasTitlePlugin(runtime, scopes, path), false);
});

test("real plugin names a new local session once; a same-text manual rename wins", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
  const dataDir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "plugin-title-"));
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir, onStderr() {} });
  t.after(async () => { await host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  await host.handshake();
  const pluginId = "demo.title";
  const scopes = new Map([[pluginId, { mode: "global", projects: [] }]]);
  const create = async () => {
    const { session } = await host.call("session.create", { title: "新建任务", defaultTitle: true });
    const id = session.id;
    assert.equal((await host.call("session.deriveTitle", { id, expectedTitle: session.title, title: "First" })).ok, true);
    for (const [n, role, content] of [[1, "user", "First"], [2, "assistant", "Answer"], [3, "user", "Later"]]) {
      await host.call("session.appendMessage", { sessionId: id, message: { ...message, id: `${id}-${n}`, role, content, status: "complete" } });
    }
    return id;
  };
  const first = await create(), second = await create();
  const changes = [];
  const lock = createSessionCoordination({ activeTurns: new Map(), getMainWindow: () => null, getViewingSessionId: () => null });
  const autoTitle = createPluginAutoTitle({ getHost: () => host, scopes,
    acquire: lock.acquireSessionOperation, busy: lock.isSessionBusy, notify: event => changes.push(event),
    outbox: { assertRecoveryReady: async () => {}, size: () => 0 } });
  const runtime = new PluginRuntime({ hostEntry: hostProcessEntry, spawnProcess: forkPluginProcess, autoTitle });
  const dir = writePlugin({ id: pluginId, permissions: [titleGrant], main: `module.exports = { async onLoad() {
    for (const sessionId of ${JSON.stringify([first, second])}) {
      await pi.commands.register({ id: sessionId, title: "Title", run: async () => {
        const context = await pi.session.getAutoTitleContext({ sessionId });
        const result = await pi.session.setAutoTitle({ sessionId, expectedTitle: "First", title: "Generated" });
        await pi.ui.showToast(JSON.stringify([context, result]));
      } });
    }
  } };` });
  t.after(async () => { await runtime.unload(pluginId); await rm(dir, { recursive: true, force: true }); });
  await runtime.loadFromPath(dir, [titleGrant]);
  const name = async id => { await runCommand(runtime, id); return JSON.parse(runtime.drainToasts().at(-1)); };
  const [context, result] = await name(first);
  assert.deepEqual([context.sessionId, context.expectedTitle, context.userPrompt, context.assistantReply], [first, "First", "First", "Answer"]);
  assert.equal(result.updated, true);
  assert.deepEqual(await name(first), [null, { updated: false }]);
  await host.call("session.rename", { id: second, title: "First" });
  assert.deepEqual(await name(second), [null, { updated: false }]);
  assert.equal((await host.call("session.get", { id: first })).session.title, "Generated");
  assert.equal((await host.call("session.get", { id: second })).session.title, "First");
  assert.deepEqual(changes, [{ reason: "plugin.session.setAutoTitle", pluginId, sessionId: first }]);
});

test("plugin process edits a real desktop transcript through the broker and host-core", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const { createPluginSessionWrites } = await import("../electron/main/services/plugin-session-writes.ts");
  const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
  const dataDir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "plugin-history-"));
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir, onStderr() {} });
  t.after(async () => {
    await host.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await host.handshake();
  const id = (await host.call("session.create")).session.id;
  const activeTurns = new Map();
  const lock = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const changes = [];
  const writes = createPluginSessionWrites({
    acquire: lock.acquireSessionOperation, busy: lock.isSessionBusy,
    outbox: { assertRecoveryReady: async () => {}, size: () => 0 },
    getHost: () => host, getSidecar: () => null,
    notify: event => changes.push(event), invalidate() {}, cleanupFailed: () => assert.fail(),
  });
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry, spawnProcess: forkPluginProcess, ...globalSession,
    session: {
      ...writes,
      listMessages: (pluginId, input) => host.call("plugin.session.listMessages", { ...input, pluginId }),
    },
  });
  const dir = writePlugin({ id: "demo.history", permissions: historyGrants,
    main: `module.exports = { async onLoad() {
      const sessionId = ${JSON.stringify(id)};
      const message = ${JSON.stringify(message)};
      await pi.commands.register({ id: "write", title: "Write", run: async () => {
        try {
          const result = await pi.session.appendMessage({ sessionId, message });
          await pi.session.appendMessage({ sessionId, message });
          const page = await pi.session.listMessages({ sessionId });
          await pi.ui.showToast(JSON.stringify([result, page.items.map(row => row.content)]));
        } catch (error) { await pi.ui.showToast(error.code); }
      }});
      await pi.commands.register({ id: "edit", title: "Edit", run: async () => {
        await pi.session.rename({ sessionId, title: "edited" });
        await pi.session.replaceMessages({ sessionId, messages: [{ ...message, id: "a" }, { ...message, id: "b" }] });
        await pi.session.truncateFrom({ sessionId, fromMessageId: "b" });
        await pi.session.deleteMessage({ sessionId, messageId: "a" });
        const page = await pi.session.listMessages({ sessionId });
        await pi.ui.showToast(String(page.items.length));
        await pi.session.delete({ sessionId, mode: "trash" });
        await pi.session.delete({ sessionId, mode: "purge" });
      }});
    } };`,
  });
  t.after(async () => { await runtime.unload("demo.history"); await rm(dir, { recursive: true, force: true }); });
  await runtime.loadFromPath(dir, historyGrants);
  activeTurns.set(id, "busy");
  await runCommand(runtime, "write");
  assert.deepEqual(runtime.drainToasts(), ["TURN_RUNNING"]);
  activeTurns.delete(id);
  await runCommand(runtime, "write");
  assert.deepEqual(runtime.drainToasts(), [JSON.stringify([{ messageId: "m" }, [message.content]])]);
  assert.equal((await host.call("session.get", { id })).session.messages.length, 1);
  await runCommand(runtime, "edit");
  assert.deepEqual(runtime.drainToasts(), ["0"]);
  assert.deepEqual(changes, ["appendMessage", "rename", "replaceMessages", "truncateFrom", "deleteMessage", "delete", "delete"]
    .map(method => ({ reason: `plugin.session.${method}`, sessionId: id, pluginId: "demo.history" })));
  assert.deepEqual((await host.call("plugin.session.list", { pluginId: "demo.history", scope: "all" })).items, []);
});

for (const [i, grant] of historyGrants.entries()) {
  test(`${grant} independently grants only its own operations and never getActive`, async (t) => {
    const requests = historyCalls.map(([api, input]) => [api, { ...input, scope: "own", pluginId: "fake" }]);
    const { id, calls, audit, run } = await sessionPlugin(t, historyGrants, {
      exercise: [...requests, ["getActive"], ["getLlmContext"], ["import", {}]],
    }, globalSession, [grant]);
    const allowed = historyCalls.slice(i * 3, i === 2 ? undefined : i * 3 + 3);
    assert.deepEqual(await run("exercise"), [
      ...historyCalls.map((row) => allowed.includes(row) ? row[0] : denied), denied, denied, denied,
    ]);
    assert.deepEqual(calls, allowed.map(([api, input]) => [api, id, { ...input, scope: "all" }]));
    const entries = audit.filter((row) => historyCalls.some(([api]) => row.api === `session.${api}`));
    assert.deepEqual(entries.map((row) => [row.pluginId, row.ok, row.scope, row.errorCode]),
      historyCalls.map((row) => allowed.includes(row) ? [id, true, "all", undefined] : [id, false, "denied", denied]));
    assert.doesNotMatch(JSON.stringify(entries), /private-|fake|desktop/);
  });
}

test("neither declaration alone nor missing global activation authorizes history", async (t) => {
  for (const [services, grants] of [[{}, historyGrants], [globalSession, null], [globalSession, []]]) {
    const { run, calls } = await sessionPlugin(t, historyGrants, { check: historyCalls }, services, grants);
    assert.deepEqual(await run("check"), historyCalls.map(() => denied));
    assert.deepEqual(calls, []);
  }
});

test("scope is recomputed on every call; own fallback ignores spoofed authority and never edits messages", async (t) => {
  let active = false;
  const requests = [["list", {}], ...historyCalls.slice(1)];
  const { id, calls, run, runtime, audit } = await sessionPlugin(t, [...historyGrants, ...ownGrants], {
    exercise: requests.map(([api, input]) => [api, { ...input, scope: "all", pluginId: "fake" }]),
  }, { isPluginGloballyActive: () => active });
  const own = ["list", "get", "listMessages", "rename", "delete"];
  const expected = requests.map(([api]) => own.includes(api) ? api : denied);
  assert.deepEqual(await run("exercise"), expected);
  assert.deepEqual(calls, requests.filter(([api]) => own.includes(api)).map(([api, input]) => [api, id, input]));
  assert.equal(audit.find((entry) => entry.api === "session.list").scope, "own");
  active = true;
  assert.deepEqual(await run("exercise"), requests.map(([api]) => api));
  assert.equal(calls.at(-1)[2].scope, "all");
  for (const grant of historyGrants) runtime.getLoaded(id).permissions.delete(grant);
  assert.deepEqual(await run("exercise"), expected);
  assert.equal(calls.at(-1)[2].scope, undefined);
});

test("read.all stays on the visible projection, history takes precedence only while globally active", async (t) => {
  let active = false;
  const visible = [];
  const host = { call: async (method, input) => {
    assert.equal(method, "session.get");
    assert.deepEqual(input, { id: sessionId, summaryOnly: true });
    return { session: { id: sessionId, source: "desktop", projectPath: "/workspace" } };
  } };
  const current = createVisibleSession(() => host, () => true);
  await current.set({ sessionId });
  const { calls, run } = await sessionPlugin(t, ["session.read.all", "session.read.history"], {
    read: [["getActive"], ["list"], ["get", { sessionId }], ["listMessages", { sessionId, scope: "all" }]],
  }, {
    isPluginGloballyActive: () => active,
    visibleSession: {
      ...current,
      activeSnapshot: async (pluginId) => {
        const snapshot = await current.activeSnapshot(pluginId);
        return snapshot ? { ...snapshot, receipt: "visible" } : null;
      },
      listMessages: async (_, input) => { visible.push(input); return { receipt: "excerpt" }; },
    },
  });
  assert.deepEqual(await run("read"), ["visible", denied, denied, "excerpt"]);
  assert.deepEqual(calls, []);
  assert.deepEqual(visible, [{ sessionId }]);
  active = true;
  assert.deepEqual(await run("read"), ["visible", "list", "get", "listMessages"]);
  assert.equal(calls.at(-1)[2].scope, "all");
});

test("history reads do not release a result after losing global activation", async (t) => {
  let active = true;
  const { run, audit } = await sessionPlugin(t, historyGrants, { read: [["get", { sessionId }]] }, {
    isPluginGloballyActive: () => active,
    session: { get: async () => { active = false; return { receipt: "private-result" }; } },
  });
  assert.deepEqual(await run("read"), [denied]);
  const entry = audit.find((row) => row.api === "session.get");
  assert.equal(entry.ok, false);
  assert.equal(entry.errorCode, denied);
  assert.doesNotMatch(JSON.stringify(entry), /private-result/);
});

test("history validates identifiers, paging, roles, times, tool fields, limits and destructive targets before dispatch", async (t) => {
  const invalid = [
    ["list", null], ["list", { updatedAfter: "bad" }], ["get", { sessionId: " " }], ["listMessages", { sessionId, order: "invalid" }],
    ["rename", { sessionId, title: "" }], ["delete", { sessionId, mode: "wipe" }],
    ["appendMessage", { sessionId, message: { ...message, role: ["user"] } }],
    ["appendMessage", { sessionId, message: { ...message, createdAt: "2026-02-30T00:00:00Z" } }],
    ["appendMessage", { sessionId, message: { ...message, role: "tool", toolName: "read", toolCallId: "t1", toolStatus: "success" } }],
    ["appendMessage", { sessionId, message: { ...message, id: " bad" } }],
    ["appendMessage", { sessionId, message: { ...message, status: "running" } }],
    ["replaceMessages", { sessionId, messages: [message, message] }],
    ["get", { sessionId: "a\nb" }], ["truncateFrom", { sessionId, keepCount: 1, fromMessageId: "m" }],
    ["appendMessage", { sessionId, message: { ...message, toolArgs: {} } }],
    ["replaceMessages", { sessionId, messages: [message, { ...message, id: "m2", createdAt: "2025-01-01T00:00:00Z" }] }],
    ["deleteMessage", { sessionId, messageId: " " }], ["truncateFrom", { sessionId }],
    ["truncateFrom", { sessionId, keepCount: -1 }], ["truncateFrom", { sessionId, fromMessageId: "" }],
  ];
  const oversized = [
    ["get", { sessionId: "é".repeat(65) }], ["list", { limit: 201 }], ["listMessages", { sessionId, contentLimit: 512001 }],
    ["replaceMessages", { sessionId, messages: Array(2001).fill(message) }],
    ["appendMessage", { sessionId, message: { ...message, content: "x".repeat(512 * 1024 + 1) } }],
  ];
  const { calls, run } = await sessionPlugin(t, historyGrants, { invalid, oversized }, globalSession);
  assert.deepEqual(await run("invalid"), invalid.map(() => "INVALID_PARAMS"));
  assert.deepEqual(await run("oversized"), oversized.map(() => "LIMIT_EXCEEDED"));
  assert.deepEqual(calls, []);
});

test("process history grants never add renderer panel channels", async (t) => {
  const { runtime, id, calls } = await sessionPlugin(t, historyGrants, {}, globalSession);
  for (const [api, input] of historyCalls) {
    await assert.rejects(runtime.invokePanelBridge(id, `session.${api}`, input), { code: "UNSUPPORTED" });
  }
  assert.deepEqual(calls, []);
});

test("host refusals retain their codes but never copy error messages into session audit", async (t) => {
  const { run, audit } = await sessionPlugin(t, historyGrants, { edit: historyCalls.slice(4, 6) }, {
    ...globalSession,
    session: { replaceMessages: async () => {
      throw Object.assign(new Error("private-error"), { data: { errorCode: "TURN_RUNNING" } });
    } },
  });
  assert.deepEqual(await run("edit"), ["UNSUPPORTED", "TURN_RUNNING"]);
  const entry = audit.find((row) => row.api === "session.replaceMessages");
  assert.deepEqual([entry.scope, entry.ok, entry.errorCode], ["all", false, "TURN_RUNNING"]);
  assert.doesNotMatch(JSON.stringify(entry), /private-/);
});

test("all four transcript mutations share 60 slots, separate from 20 session deletions", async (t) => {
  const writes = [historyCalls[4], historyCalls[5], historyCalls[8], historyCalls[9]];
  const { calls, run } = await sessionPlugin(t, historyGrants, {
    fill: [...Array(15).fill(writes).flat(), ...Array(20).fill(historyCalls[6])],
    limited: [...writes, historyCalls[7]],
  }, globalSession);
  assert.equal((await run("fill")).includes("RATE_LIMITED"), false);
  assert.deepEqual(await run("limited"), Array(5).fill("RATE_LIMITED"));
  assert.equal(calls.length, 80);
});
