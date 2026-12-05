import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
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

function writePlugin(id, { commands = [], main = pluginMain } = {}) {
  const path = mkdtempSync(join(root, "plugin-"));
  writeFileSync(join(path, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "0.0.1", main: "main.cjs",
    contributes: { commands },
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
