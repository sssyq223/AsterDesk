import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
import { IPC, trustedExtensionCommandId } from "@asterdesk/shared";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "command-ownership-"));
const previousDataDir = process.env.ASTERDESK_DATA_DIR;
process.env.ASTERDESK_DATA_DIR = join(root, "data");
test.after(() => {
  if (previousDataDir === undefined) delete process.env.ASTERDESK_DATA_DIR;
  else process.env.ASTERDESK_DATA_DIR = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const A = "com.example.owner-a";
const B = "com.example.owner-b";
const commandId = "legacy arbitrary command / open";

// Exercise the real plugin API, wire protocol, broker and command callbacks.
// Only the Electron utilityProcess boundary is replaced with Node's fork.
const pluginMain = `
  async function registerCommand(input) {
    await pi.commands.register({
      ...input,
      run: async () => pi.ui.showToast(pi.plugin.getId() + ":" + input.title),
    });
  }
  module.exports = {
    async onLoad() {
      for (const command of pi.plugin.getManifest().contributes?.commands ?? []) {
        await registerCommand(command);
      }
    },
    async onPanelInvoke(channel, input) {
      try {
        if (channel === "register") await registerCommand(input);
        else if (channel === "unregister") await pi.commands.unregister(input.id);
        else throw new Error("unknown test operation");
        return { ok: true };
      } catch (error) {
        return { ok: false, code: error.code, message: error.message };
      }
    },
  };
`;

function writePlugin(id, { commands = [], uiSlots, sessionCollaborationSidebar, permissions, main = pluginMain } = {}) {
  const path = mkdtempSync(join(root, "plugin-"));
  writeFileSync(join(path, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "0.0.1", main: "main.cjs",
    permissions, contributes: { commands, uiSlots, sessionCollaborationSidebar },
  }));
  writeFileSync(join(path, "main.cjs"), main);
  return path;
}

function createRuntime(t) {
  const exits = [];
  const runtime = new PluginRuntime({
    hostEntry: join(here, "../electron/main/plugin-host-process.mjs"),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      exits.push(new Promise((resolve) => child.once("exit", resolve)));
      return {
        postMessage: (message) => { if (child.connected) child.send(message); },
        onMessage: (handler) => child.on("message", handler),
        onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
  });
  t.after(async () => {
    await runtime.disposeAll();
    await Promise.all(exits);
  });
  return runtime;
}

async function loadPair(t) {
  const runtime = createRuntime(t);
  await runtime.loadFromPath(writePlugin(A));
  await runtime.loadFromPath(writePlugin(B));
  return runtime;
}

function invoke(runtime, owner, operation, input) {
  return runtime.invokePanelBridge(owner, operation, input);
}

async function registerCommand(runtime, owner, id = commandId, title = "Original") {
  return invoke(runtime, owner, "register", { id, title, category: "Tests", keywords: [title] });
}

function findCommand(runtime, id = commandId) {
  return runtime.getCommands().find((command) => command.id === id);
}

async function assertRuns(runtime, owner, title, id = commandId) {
  await findCommand(runtime, id).run();
  assert.deepEqual(runtime.drainToasts(), [`${owner}:${title}`]);
}

// Import the real IPC handlers without starting Electron's native windows.
const { registerMarketIpc } = await import("../electron/main/ipc/market-ipc.ts");
const pluginIpc = new URL("../electron/main/ipc/plugin-ipc.ts", import.meta.url);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL === pluginIpc.href && ["electron", "../browser-host", "../plugin-view-host"].includes(name)) {
      return { url: 'data:text/javascript,export const dialog = {}, BROWSER_PLUGIN_ID = "pi.browser", PluginViewHost = class {};', shortCircuit: true };
    }
    return next(name, context);
  },
});
const { registerPluginIpc } = await import(pluginIpc.href).finally(() => hooks.deregister());

test("sidebar registration follows the live opt-in, lifecycle and collaboration grant", async (t) => {
  const plugins = createRuntime(t);
  const row = { id: A, enabled: true, status: "ready", sessionCollaborationSidebar: true };
  const host = { async call(method) { assert.equal(method, "plugins.list"); return { plugins: [row] }; } };
  const handlers = new Map();
  registerPluginIpc({
    plugins, getHost: () => host,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    rememberPluginScopes() {}, liveVoice: { async setVoicePlugin() {} },
  });
  const list = async () => (await handlers.get(IPC.invoke.pluginList)()).plugins[0];
  const absent = async () => assert.equal("sessionCollaborationSidebar" in await list(), false);
  await absent();
  await plugins.loadFromPath(writePlugin(A));
  await absent();
  await plugins.loadFromPath(writePlugin(A, { sessionCollaborationSidebar: true }), []);
  assert.equal((await list()).sessionCollaborationSidebar, true);
  row.enabled = false;
  await absent();
  row.enabled = true;
  row.status = "load_error";
  await absent();
  row.status = "ready";
  const loaded = plugins.getLoaded(A);
  for (const key of ["ready", "disposing"]) {
    loaded[key] = !loaded[key];
    await absent();
    loaded[key] = !loaded[key];
  }
  const path = writePlugin(A, { sessionCollaborationSidebar: true, permissions: ["desktop.control"] });
  await plugins.loadFromPath(path, ["desktop.control"]);
  assert.equal((await list()).sessionCollaborationSidebar, true);
  await plugins.loadFromPath(path, []);
  await absent();
  await plugins.unload(A);
  await absent();
});

test("slot IPC publishes live controls and dispatches only their current owner's commands", async (t) => {
  const plugins = createRuntime(t);
  const uiSlots = [
    { id: "open", slot: "userAction", position: "right", title: "Open", command: "a.open" },
    { id: "menu", slot: "composerControl", position: "left", title: "More", items: [{ title: "Save", command: "a.save" }] },
  ];
  const path = writePlugin(A, {
    commands: [{ id: "a.open", title: "Open" }, { id: "a.save", title: "Save" }], uiSlots,
  });
  const row = { id: A, enabled: true, status: "ready", uiSlots: [{ id: "stale" }] };
  const host = { async call(method) { assert.equal(method, "plugins.list"); return { plugins: [row] }; } };
  const handlers = new Map();
  const events = [];
  let workspace = "/allowed";
  const deps = {
    plugins, getHost: () => host,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    sendToRenderer: (...args) => events.push(args),
  };
  registerPluginIpc({ ...deps, rememberPluginScopes() {}, liveVoice: { async setVoicePlugin() {} } });
  registerMarketIpc({
    ...deps, optionalWorkspaceRoot: async () => workspace,
    pluginActiveInProject: (id, root) => id === A && root === "/allowed",
  });
  const list = async () => (await handlers.get(IPC.invoke.pluginList)()).plugins[0].uiSlots;
  const execute = handlers.get(IPC.invoke.commandPaletteExecute);
  assert.equal(await list(), undefined);
  await plugins.loadFromPath(path);
  const slots = await list();
  assert.deepEqual(slots, uiSlots);
  const owner = { pluginId: A, slotId: slots[0].id };
  assert.deepEqual(await execute(slots[0].command, owner), { ok: true, commandId: "a.open" });
  await execute(slots[1].items[0].command, { ...owner, slotId: slots[1].id });
  await execute("a.save");
  assert.deepEqual(events.splice(0), ["Open", "Save", "Save"].map(title => [IPC.event.toast, { message: `${A}:${title}` }]));
  assert.deepEqual(await execute("builtin.session.new"), { ok: true, commandId: "builtin.session.new" });
  const extension = trustedExtensionCommandId("demo");
  await assert.rejects(execute(extension), /inside a session/);
  for (const invalid of [null, [], A, { pluginId: A }, { pluginId: 1, slotId: "open" }]) {
    await assert.rejects(execute("a.open", invalid), /invalid plugin slot command/);
  }
  for (const id of [42, "builtin.session.new", extension]) {
    await assert.rejects(execute(id, owner), /invalid plugin slot command/);
  }
  await assert.rejects(execute("a.save", owner), /unavailable/);
  await assert.rejects(execute("a.open", { ...owner, slotId: "missing" }), /unavailable/);
  workspace = "/other";
  await assert.rejects(execute("a.open", owner), /unavailable/);
  workspace = "/allowed";
  row.enabled = false;
  assert.equal(await list(), undefined);
  row.enabled = true;
  row.status = "load_error";
  assert.equal(await list(), undefined);
  row.status = "ready";
  const loaded = plugins.getLoaded(A);
  for (const key of ["ready", "disposing"]) {
    loaded[key] = !loaded[key];
    assert.equal(await list(), undefined);
    await assert.rejects(execute("a.open", owner), /unavailable/);
    loaded[key] = !loaded[key];
  }
  let release;
  workspace = new Promise(resolve => { release = resolve; });
  const pending = execute("a.open", owner);
  await plugins.loadFromPath(path);
  release("/allowed");
  await assert.rejects(pending, /unavailable/);
  await invoke(plugins, A, "unregister", { id: "a.open" });
  await plugins.loadFromPath(writePlugin(B));
  assert.deepEqual(await registerCommand(plugins, B, "a.open"), { ok: true });
  await assert.rejects(execute("a.open", owner), /unavailable/);
  assert.deepEqual(events, []);
});

test("a foreign registration cannot replace the owner's descriptor or callback", async (t) => {
  const runtime = await loadPair(t);
  assert.deepEqual(await registerCommand(runtime, A), { ok: true });
  const original = findCommand(runtime);
  assert.deepEqual(await registerCommand(runtime, B, commandId, "Hijacked"), {
    ok: false, code: "CONFLICT", message: `command already registered: ${commandId}`,
  });
  assert.equal(findCommand(runtime), original);
  assert.equal(original.pluginId, A);
  assert.equal(original.title, "Original");
  assert.deepEqual(original.keywords, ["Original"]);
  await assertRuns(runtime, A, "Original");
});

test("a foreign unregister is denied without removing the owner's command", async (t) => {
  const runtime = await loadPair(t);
  await registerCommand(runtime, A);
  const original = findCommand(runtime);
  assert.deepEqual(await invoke(runtime, B, "unregister", { id: commandId }), {
    ok: false, code: "PERMISSION_DENIED", message: `command belongs to another plugin: ${commandId}`,
  });
  assert.equal(findCommand(runtime), original);
  await assertRuns(runtime, A, "Original");
});

test("the owner can update and unregister legacy IDs; missing unregister stays a no-op", async (t) => {
  const runtime = await loadPair(t);
  for (const id of [commandId, "open", "voice.pushToTalk", "plugin:old:action"]) {
    assert.deepEqual(await registerCommand(runtime, A, id), { ok: true });
    assert.deepEqual(await registerCommand(runtime, A, id, "Updated"), { ok: true });
    assert.equal(findCommand(runtime, id).title, "Updated");
    assert.deepEqual(findCommand(runtime, id).keywords, ["Updated"]);
    await assertRuns(runtime, A, "Updated", id);
    assert.deepEqual(await invoke(runtime, A, "unregister", { id }), { ok: true });
    assert.equal(findCommand(runtime, id), undefined);
    assert.deepEqual(await invoke(runtime, B, "unregister", { id }), { ok: true });
    assert.deepEqual(await registerCommand(runtime, B, id, "Transferred"), { ok: true });
    await assertRuns(runtime, B, "Transferred", id);
  }
  assert.deepEqual(await invoke(runtime, A, "unregister", { id: "" }), { ok: true });
});

test("unload and reload release only their owner's commands", async (t) => {
  const runtime = createRuntime(t);
  const pathA = writePlugin(A, { commands: [{ id: "owner.a", title: "A" }] });
  await runtime.loadFromPath(pathA);
  await runtime.loadFromPath(writePlugin(B, { commands: [{ id: "owner.b", title: "B" }] }));
  await registerCommand(runtime, A);
  await runtime.unload(B);
  await assertRuns(runtime, A, "Original");
  await runtime.loadFromPath(pathA);
  assert.equal(findCommand(runtime), undefined, "reload must drop dynamic registrations");
  await assertRuns(runtime, A, "A", "owner.a");
  await runtime.loadFromPath(writePlugin(B));
  await registerCommand(runtime, B);
  await runtime.unload(A);
  assert.equal(findCommand(runtime, "owner.a"), undefined);
  await assertRuns(runtime, B, "Original");
});

test("a manifest-driven load collision rolls back only the failing plugin", async (t) => {
  const runtime = createRuntime(t);
  await runtime.loadFromPath(writePlugin(A, { commands: [{ id: "shared.open", title: "A" }] }));
  const original = findCommand(runtime, "shared.open");
  await assert.rejects(runtime.loadFromPath(writePlugin(B, {
    commands: [{ id: "b.temporary", title: "B" }, { id: "shared.open", title: "Hijacked" }],
  })), { code: "CONFLICT", message: "command already registered: shared.open" });
  assert.equal(runtime.getLoaded(B), undefined);
  assert.equal(findCommand(runtime, "b.temporary"), undefined);
  assert.equal(findCommand(runtime, "shared.open"), original);
  await assertRuns(runtime, A, "A", "shared.open");
  // A declaration alone is metadata, not a second registration path.
  await runtime.loadFromPath(writePlugin(B, {
    commands: [{ id: "shared.open", title: "Metadata only" }], main: "module.exports = {};",
  }));
  await runtime.unload(B);
  assert.equal(findCommand(runtime, "shared.open"), original);
  await assertRuns(runtime, A, "A", "shared.open");
});

test("concurrent plugin registrations grant one owner and leave the loser unable to remove it", async (t) => {
  const runtime = await loadPair(t);
  const attempts = await Promise.all([
    registerCommand(runtime, A, commandId, "A"),
    registerCommand(runtime, B, commandId, "B"),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.ok).length, 1);
  assert.deepEqual(attempts.find((attempt) => !attempt.ok), {
    ok: false, code: "CONFLICT", message: `command already registered: ${commandId}`,
  });
  const winner = attempts[0].ok ? A : B;
  const loser = winner === A ? B : A;
  assert.equal(findCommand(runtime).pluginId, winner);
  await assertRuns(runtime, winner, winner === A ? "A" : "B");
  assert.deepEqual(await invoke(runtime, loser, "unregister", { id: commandId }), {
    ok: false, code: "PERMISSION_DENIED", message: `command belongs to another plugin: ${commandId}`,
  });
  await runtime.unload(loser);
  await assertRuns(runtime, winner, winner === A ? "A" : "B");
});
