import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostProcess } from "@asterdesk/host-runtime";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createPluginProjectLister } = await import("../electron/main/services/plugin-projects.ts");
const { invalidatePluginSessionScope } = await import("../electron/main/plugin-session-access.ts");
const id = "demo.projects";
const permission = "projects.read";
const globalScope = { mode: "global", projects: [] };
const scoped = (...projects) => ({ mode: "projects", projects });
const project = (id, path, lastOpenedAt) => ({ id, path, name: path.slice(1), lastOpenedAt, pinned: id === 5 });
const projects = [project(5, "/b", 10), project(2, "/a", 10), project(6, "/a/sub", 30)];
const groups = [{ id: "not-a-project-id", primaryPath: "/a", name: "Group", roots: [
  { path: "/b", name: "Other", position: 2 }, { path: "/a", name: "Home", position: 3 },
  { path: "/a/sub", name: "Sub", position: 1 },
] }];
const host = { isAvailable: () => true, async call(method) {
  if (method === "projects.list") return { projects };
  assert.equal(method, "project.groups.list");
  return { groups };
} };
const temp = () => mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "project-list-"));

async function plugin(t, listProjects, grants, permissions = [permission]) {
  const path = await temp();
  const runtime = new PluginRuntime({
    listProjects,
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
      return {
        postMessage: message => child.connected && child.send(message),
        onMessage: handler => child.on("message", handler),
        onExit: handler => child.on("exit", code => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
  });
  t.after(async () => { await runtime.unload(id); await rm(path, { recursive: true, force: true }); });
  await writeFile(join(path, "manifest.json"), JSON.stringify({
    schemaVersion: 1, name: id, id, version: "1.0.0", permissions, main: "main.js",
  }));
  await writeFile(join(path, "main.js"), `module.exports = { async onLoad() {
    await pi.commands.register({ id: "list", title: "List", run: async () => {
      try { await pi.ui.showToast(JSON.stringify(await pi.projects.list())); }
      catch (error) { await pi.ui.showToast(JSON.stringify(error.code)); }
    } });
  } };`);
  await runtime.loadFromPath(path, grants);
  return {
    loaded: runtime.getLoaded(id),
    panel: () => runtime.invokePanelBridge(id, "projects.list", { pluginId: "other", scope: "global" }),
    run: async () => {
      await runtime.getCommands().find(command => command.id === "list").run();
      return JSON.parse(runtime.drainToasts().at(-1));
    },
  };
}

test("process and panel share live activation scope; grouped secondary paths need their own coverage", async t => {
  const scopes = new Map([[id, scoped("/a")], ["other", globalScope]]);
  const { panel, run } = await plugin(t, createPluginProjectLister(() => host, scopes, assert.fail), [permission]);
  const result = await run();
  assert.deepEqual(result, await panel());
  assert.deepEqual(result.map(p => p.projectId), ["6", "2"]);
  assert.deepEqual(result[1], { projectId: "2", primaryPath: "/a", name: "Group", roots: [
    { path: "/a", name: "Home", primary: true }, { path: "/a/sub", name: "Sub", primary: false },
  ] });
  scopes.set(id, globalScope);
  const all = await panel();
  assert.deepEqual(all.map(p => p.projectId), ["6", "2", "5"]);
  assert.deepEqual(all[1].roots.map(r => r.path), ["/a", "/a/sub", "/b"]);
  scopes.set(id, scoped("/b"));
  assert.deepEqual((await run()).map(p => p.projectId), ["5"]);
  scopes.delete(id);
  assert.deepEqual(await panel(), []);
});

test("legacy declarations, project creation and an undeclared grant never authorize discovery", async t => {
  for (const [grants, permissions] of [[undefined, [permission]], [["project.create"], ["project.create"]], [[permission], []]]) {
    const { run, panel } = await plugin(t, assert.fail, grants, permissions);
    assert.equal(await run(), "PERMISSION_DENIED");
    await assert.rejects(panel(), { code: "PERMISSION_DENIED" });
  }
});

test("pending panel results are fenced on scope change and permission revocation", async t => {
  const { loaded, panel } = await plugin(t, async () => [{ projectId: "1" }], [permission]);
  const stale = panel();
  invalidatePluginSessionScope(loaded);
  assert.deepEqual(await stale, []);
  const revoked = panel();
  loaded.permissions.delete(permission);
  await assert.rejects(revoked, { code: "PERMISSION_DENIED" });
});

test("bad metadata degrades to primary roots; host changes and failed catalogs do not leak results", async () => {
  const failures = [];
  const scopes = new Map([[id, globalScope]]);
  let current = { ...host, call: async method => method === "projects.list" ? { projects } : null };
  const list = createPluginProjectLister(() => current, scopes, method => failures.push(method));
  assert.ok((await list(id)).every(p => p.roots.length === 1));
  current = { ...host, call: async () => { throw new Error("offline"); } };
  assert.deepEqual(await list(id), []);
  assert.deepEqual(failures, ["project.groups.list", "projects.list"]);
  current = { ...host, call: async method => {
    if (method === "project.groups.list") current = host;
    return host.call(method);
  } };
  assert.deepEqual(await list(id), []);
  const pending = list(id);
  scopes.set(id, scoped("/b"));
  assert.deepEqual((await pending).map(p => p.projectId), ["5"]);
});

test("real Host project IDs round-trip through the process without activating a workspace", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const base = await temp();
  const real = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(base, "data"), onStderr() {} });
  t.after(async () => { await real.dispose(); await rm(base, { recursive: true, force: true }); });
  await real.handshake();
  const path = join(base, "work");
  await mkdir(path);
  const { project } = await real.call("projects.create", { path });
  const before = await real.call("workspace.get");
  const list = createPluginProjectLister(() => real, new Map([[id, scoped(project.path)]]), assert.fail);
  const { run } = await plugin(t, list, [permission]);
  const [item] = await run();
  assert.equal(item.projectId, String(project.id));
  assert.equal(item.primaryPath, project.path);
  assert.deepEqual(await real.call("workspace.get"), before);
});
