import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { Host, resolveHostBinary } from "../../../scripts/e2e/host.mjs";
import * as shared from "@asterdesk/shared";
import * as files from "@asterdesk/host-runtime";
import { harness, MemoryLink, OWNER_TOKEN } from "@asterdesk/racp/test-harness";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const roots = await import("../electron/main/workspace-roots.ts");
const remote = await import("../electron/main/bootstrap/remote-hosts.ts");
const { createRemoteHostRegistry } = await import("../electron/main/remote/remote-host-registry.ts");
const { createBackendRouter } = await import("../electron/main/remote/backend-router.ts");
const { createRacpRemoteHostClient } = await import("../electron/main/remote/racp-remote-host-client.ts");
const { createRemoteWorkspaceFilesReader } = await import("../electron/main/services/plugin-remote-workspace-files.ts");
const { createPluginFileReads } = await import("../electron/main/plugin-remote-files.ts");

function load(moduleName) {
  const source = readFileSync(new URL(`../electron/main/${moduleName}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const modules = {
    "node:path": path, "@asterdesk/shared": shared, "@asterdesk/host-runtime": files,
    "../workspace-roots": roots, "../bootstrap/remote-hosts": remote,
    "../git-watch": { GitProjectWatcher: class {} },
    "../session-link-recovery": { createSessionLinkRecovery() {} },
  };
  const exports = {};
  new Function("require", "exports", outputText)(id => modules[id] ?? {}, exports);
  return exports;
}

function registerProjects(host, dataDir) {
  const handlers = new Map();
  const sender = {};
  let active = null;
  load("ipc/workspace-ipc").registerWorkspaceIpc({
    registrar: {
      handle: (channel, fn) => handlers.set(channel, fn),
      handleWithEvent: (channel, fn) => handlers.set(channel, input => fn(sender, input)),
      assertMainWindowSender: event => assert.equal(event, sender),
    },
    getHost: () => host, getSidecar: () => null, dataDir,
    currentWorkspacePath: () => active, setCurrentWorkspacePath: value => { active = value; },
    persistenceOutbox: { async assertRecoveryReady() {} }, withGitBranch: roots.withGitBranch,
  });
  return {
    call: (key, input) => handlers.get(shared.IPC.invoke[key])(input),
    current: () => active,
  };
}

test("opaque project selection cannot launch a local agent or access local project files", async () => {
  const identity = "remote-project:example";
  const host = { async call(method, input) {
    if (method === "workspace.set" && input.path !== identity) throw new Error("unknown remote project");
    if (method === "projects.list") return { projects: [{ path: identity }] };
    if (method === "workspace.set" || method === "workspace.get") return { workspace: { path: identity, name: "Example" } };
    assert.fail(method);
  } };
  const { call, current } = registerProjects(host, tmpdir());
  await call("projectSet", identity);
  await assert.rejects(call("projectSet", "remote-project:missing"), /unknown remote project/);
  assert.equal(current(), identity);
  await assert.rejects(call("fsList", {}), { code: "UNSUPPORTED" });
  await assert.rejects(call("projectGitDetails", { path: identity }), { code: "UNSUPPORTED" });
  await assert.rejects(call("projectOpenFolder", identity), { code: "UNSUPPORTED" });
  assert.deepEqual(await call("workspaceDiff"), { repo: false, clean: true, files: [] });
  const launch = load("runtime/session-launch").createSessionLaunchRuntime({ runtimeState: { host } });
  await assert.rejects(launch.resolveAgentRuntimeLaunch("s", { projectPath: identity }, {}), { code: "UNSUPPORTED" });
});

test("create, select, restart, list, preview and remove a persisted remote project through RACP", {
  skip: !process.env.ASTERDESK_HOST_BIN && "set ASTERDESK_HOST_BIN for the isolated host-core path",
  timeout: 60_000,
}, async t => {
  const scratch = await mkdtemp(path.join(tmpdir(), "remote-project-flow-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dataDir = path.join(scratch, "local-profile");
  const browseRoot = path.join(scratch, "remote-home");
  const root = path.join(browseRoot, "CaseSensitive");
  await mkdir(dataDir);
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "guide.md"), "remote guide");
  await writeFile(path.join(root, "extra.txt"), "outside scope");
  const host = new Host(resolveHostBinary(), dataDir);
  await host.start();
  const owner = { isAvailable: () => true, call: (...args) => host.call(...args) };
  const encryption = { isAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: buf => buf.toString() };
  const registry = createRemoteHostRegistry({ dataDir, encryption });
  const hostKey = "paired-test";
  const clientInfo = { name: "flow-test", version: "1" };
  const boot = remote.createRemoteHostsBoot({
    dataDir, encryption, router: createBackendRouter(), emit() {}, clientInfo,
    buildAdapter: () => createRacpRemoteHostClient({ clientInfo, transport: async () => {
      const auth = await server.authenticator.authenticate({ authorization: `Bearer ${OWNER_TOKEN}`, urlHasToken: false, connectionId: "flow" });
      const link = new MemoryLink();
      assert.ok(server.server.accept(auth, link.serverSide()));
      return link.clientSide();
    } }),
  });
  try {
    const { workspacePluginFiles } = files.createHostOperations({ getHost: () => null, browseRoot, dataDir });
    var server = await harness({ operations: { workspacePluginFiles } });
    await registry.upsert({ hostKey, label: "Paired", url: "wss://example.invalid", deviceToken: "fixture" });
    assert.equal(await boot.open(), 1);
    remote.setActiveRemoteHostsBoot(boot);
    const { call, current } = registerProjects(owner, dataDir);
    const input = { name: "Remote", hostKey, path: root };
    await assert.rejects(call("projectGroupCreateRemote", { ...input, hostKey: "unpaired" }), /not paired/);
    await assert.rejects(call("projectGroupCreateRemote", { ...input, path: "relative" }), /Absolute remote path/);
    const { group } = await call("projectGroupCreateRemote", input);
    const identity = group.primaryPath;
    assert.match(identity, /^remote-project:/);
    await call("projectSet", identity);
    assert.equal(current(), identity);
    const first = roots.pluginWorkspaceInfo(identity);
    assert.deepEqual(first.remote, { path: root, readOnly: true });
    assert.equal(JSON.stringify(first).includes(hostKey), false);
    roots.rememberProjectGroups(null);
    await host.restart();
    const restored = await call("projectGet");
    assert.equal(restored.workspace.path, identity);
    await call("projectGroupList");
    assert.deepEqual(roots.pluginWorkspaceInfo(restored.workspace.path), first);
    const api = createPluginFileReads({
      prepare: () => ({ workspacePath: current(), currentWorkspacePath: current, isActive: () => true,
        scope: ["*.md"], assertCurrent() {}, audit() {}, read: createRemoteWorkspaceFilesReader() }),
      resolve: () => assert.fail("local resolver reached"), isProtected: () => assert.fail("local guard reached"),
    });
    const options = { workspacePath: identity };
    assert.deepEqual((await api.list("", options)).map(entry => entry.name), ["guide.md"]);
    assert.equal((await api.readPreview("guide.md", options)).content, "remote guide");
    await assert.rejects(api.readPreview("extra.txt", options), { code: "REMOTE_PATH_FORBIDDEN" });
    assert.equal((await call("projectRemove", { path: identity })).removed, true);
    assert.equal(current(), null);
    assert.equal(roots.remoteWorkspaceFor(identity), undefined);
  } finally {
    roots.rememberProjectGroups(null);
    remote.setActiveRemoteHostsBoot(null);
    await boot.closeAll();
    await host.stop();
  }
});
