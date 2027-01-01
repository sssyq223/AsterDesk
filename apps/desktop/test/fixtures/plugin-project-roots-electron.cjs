const { app, utilityProcess } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const [bundle, directory, hostEntry] = process.argv.slice(2);
app.setPath("userData", path.join(directory, "user-data"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
const result = { electron: process.versions.electron, checks: [] };
let runtime;
const children = new Set();
async function finish(code) {
  try { await runtime?.disposeAll(); } catch (error) { result.error ??= String(error); code = 1; }
  for (const child of children) child.kill();
  fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(result, null, 2));
  app.exit(code);
}
setTimeout(() => { result.error = "fixture timed out"; void finish(1); }, 25000).unref();
app.whenReady().then(async () => {
  const { PluginRuntime } = await import(pathToFileURL(bundle).href);
  const plugin = path.join(directory, "plugin");
  const a = path.join(directory, "workspace-a"), b = path.join(directory, "workspace-b");
  const chosen = path.join(directory, "chosen"), legacy = path.join(directory, "legacy");
  for (const dir of [plugin, a, b, chosen, legacy]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(legacy, "note.txt"), "legacy-only");
  const permissions = ["fs.read", "fs.write", "agent.tool.register"];
  const id = "fixture.project-roots-electron";
  fs.writeFileSync(path.join(plugin, "manifest.json"), JSON.stringify({ schemaVersion: 1, id, name: "Project roots fixture", version: "1.0.0", main: "main.cjs", permissions,
    fs: { read: { root: "userSelected", scope: ["**"] }, write: { root: "userSelected", scope: ["notes/**"] } } }));
  fs.writeFileSync(path.join(plugin, "main.cjs"), `exports.onLoad = async () => {
    await pi.agent.registerTool({name:'root',description:'Directory fixture',schema:{type:'object'},risk:'low',execute: async input => {
      if(input.action === 'legacy') return pi.fs.requestDirectory();
      if(input.action === 'read') return pi.fs.readText('note.txt');
      if(input.action === 'storage') {
        const fs = require('node:fs'), path = require('node:path');
        const root = await pi.fs.projectRoot({kind:'choose'});
        const store = path.join(root.path, 'fixture-store');
        fs.mkdirSync(store);
        if(!(await pi.fs.projectRoot({kind:'check',id:root.id}))) throw new Error('Root expired');
        fs.writeFileSync(path.join(store,'state.txt'),'process-owned-storage');
        const value = fs.readFileSync(path.join(store,'state.txt'),'utf8');
        await pi.fs.projectRoot({kind:'release',id:root.id});
        return value;
      }
      return pi.fs.projectRoot(input);
    }});
  };`);
  let workspace = a, selected = chosen, active = true;
  runtime = new PluginRuntime({
    hostEntry, getWorkspacePath: () => workspace, getWorkspacePathForSession: () => workspace,
    isPluginActiveInProject: () => active, pickDirectory: async () => selected,
    spawnProcess: ({ entry }) => {
      const child = utilityProcess.fork(entry, [], { stdio: "pipe", env: { ...process.env } });
      children.add(child);
      child.once("exit", () => children.delete(child));
      return { postMessage: m => child.postMessage(m), onMessage: cb => child.on("message", cb),
        onExit: cb => child.on("exit", cb), kill: () => child.kill() };
    },
  });
  await runtime.loadFromPath(plugin, permissions);
  const invoke = input => runtime.getTools().find(t => t.name === "root").execute(input, { sessionId: "fixture" });
  const root = await invoke({ kind: "workspace" });
  const choice = await invoke({ kind: "choose" });
  assert.equal(root.path, a); assert.equal(choice.path, chosen); assert.notEqual(root.id, choice.id);
  const duplicate = await invoke({ kind: "choose" });
  assert.notEqual(choice.id, duplicate.id);
  assert.equal(await invoke({ action: "storage" }), "process-owned-storage");
  result.checks.push("process-owned-storage-in-dedicated-subdirectory");
  result.checks.push("independent-workspace-and-picker-uuids");
  selected = legacy;
  await invoke({ action: "legacy" });
  assert.equal(await invoke({ action: "read" }), "legacy-only");
  assert.deepEqual(await invoke({ kind: "check", id: choice.id }), choice);
  result.checks.push("legacy-root-and-ordinary-fs-unchanged");
  workspace = b; runtime.broadcastEvent("workspace:changed", []);
  workspace = a; runtime.broadcastEvent("workspace:changed", []);
  assert.equal(await invoke({ kind: "check", id: root.id }), null);
  assert.deepEqual(await invoke({ kind: "check", id: choice.id }), choice);
  result.checks.push("workspace-a-b-a-does-not-revive-grants");
  fs.renameSync(chosen, chosen + "-old"); fs.mkdirSync(chosen);
  assert.equal(await invoke({ kind: "check", id: choice.id }), null);
  fs.rmdirSync(chosen); fs.renameSync(chosen + "-old", chosen);
  assert.equal(await invoke({ kind: "check", id: choice.id }), null);
  result.checks.push("directory-replacement-permanently-invalidates");
  assert.equal(await invoke({ kind: "release", id: duplicate.id }), null);
  assert.equal(await invoke({ kind: "release", id: duplicate.id }), null);
  assert.equal(await invoke({ kind: "check", id: duplicate.id }), null);
  result.checks.push("idempotent-release");
  await assert.rejects(invoke({ kind: "choose", path: chosen }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(runtime.invokePanelBridge(id, "fs.projectRoot", { kind: "choose" }), { code: "PERMISSION_DENIED" });
  active = false;
  await assert.rejects(invoke({ kind: "workspace" }), { code: "PERMISSION_DENIED" });
  active = true;
  result.checks.push("invalid-input-panel-and-project-scope-rejected");
  const beforeReload = await invoke({ kind: "workspace" });
  await runtime.loadFromPath(plugin, permissions);
  assert.equal(await invoke({ kind: "check", id: beforeReload.id }), null);
  result.checks.push("reload-cannot-reuse-grants");
  const beforeRevoke = await invoke({ kind: "workspace" });
  runtime.getLoaded(id).permissions.delete("fs.write");
  await assert.rejects(invoke({ kind: "check", id: beforeRevoke.id }), { code: "PERMISSION_DENIED" });
  result.checks.push("live-permission-revocation");
}).then(() => finish(0), error => { result.error = error.stack || String(error); return finish(1); });
