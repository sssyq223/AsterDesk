import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HostProcess } from "@asterdesk/host-runtime";
import { validateManifest } from "@asterdesk/plugin-sdk";

test("a reviewed expert stays pinned across host restart, fork, upgrade and revocation", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const base = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-host-"));
  const path = join(base, "package");
  const options = { binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(base, "profile"), onStderr() {} };
  let host = new HostProcess(options);
  t.after(async () => { await host.dispose(); await rm(base, { recursive: true, force: true }); });
  const id = "demo.expert";
  const binding = { pluginId: id, expertId: "review", boundVersion: "v1" };
  const permissions = ["agent.expert"];
  await mkdir(path);
  await writeFile(join(path, "index.js"), "module.exports = {};");
  await writeFile(join(path, "expert.mjs"), "throw Error('not executable during review');");
  const publish = async (latest, retain) => {
    const version = { entry: "expert.mjs" };
    const versions = retain ? { v1: version, v2: version } : { v2: version };
    const manifest = { id, name: "Review", schemaVersion: 1, version: "1.0.0", main: "index.js", permissions,
      contributes: { experts: [{ id: "review", label: "Review", description: "Review changes", latest, versions }] } };
    assert.equal(validateManifest(manifest).ok, true);
    await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
  };
  await publish("v1", true);
  await host.handshake();
  await assert.rejects(host.call("plugins.loadDev", { path }));
  await host.call("plugins.loadDev", { path, grantedPermissions: permissions });
  const resolve = sessionId => host.call("experts.resolve", { sessionId });
  const ordinary = (await host.call("session.create", {})).session;
  assert.deepEqual(await resolve(ordinary.id), { status: "unbound" });
  assert.deepEqual(await host.call("experts.forTurn", { sessionId: ordinary.id }), { expert: null });
  assert.deepEqual(await host.call("experts.list", {}), { experts: [{ binding, label: "Review", description: "Review changes" }] });
  const created = await host.call("experts.createPromptSession", { binding });
  assert.equal((await resolve(created.session.id)).status, "exact");
  await assert.rejects(host.call("experts.createSession", { binding: { ...binding, boundVersion: "v2" } }));
  await assert.rejects(host.call("experts.createSession", { binding: { ...binding, sessionId: ordinary.id } }));
  const { session: plan } = await host.call("experts.createSession", { binding, mode: "plan" });
  assert.equal(plan.mode, "plan");
  assert.equal((await host.call("experts.forTurn", { sessionId: plan.id })).expert.execution, undefined);
  await assert.rejects(host.call("experts.state.list", { sessionId: plan.id, binding }), { errorCode: "PERMISSION_DENIED" });
  const { session } = await host.call("experts.createSession", { binding, mode: "agent" });
  const sessionId = session.id;
  const { expert } = await host.call("experts.forTurn", { sessionId });
  assert.equal(expert.prompt, "");
  assert.ok(expert.execution.entry.endsWith("expert.mjs"));
  assert.deepEqual(expert.execution.privateTools, []);
  const listKeys = () => host.call("experts.state.list", { sessionId, binding });
  assert.deepEqual(await listKeys(), { keys: [] });
  await host.call("experts.state.batch", { sessionId, binding, changes: [{ key: "review", value: null }] });
  await assert.rejects(host.call("experts.state.list", { sessionId, binding, key: "review" }), { errorCode: "INVALID_PARAMS" });
  const message = { id: "m1", role: "user", content: "Example", createdAt: "2026-01-01T00:00:00Z" };
  await host.call("session.appendMessage", { sessionId, message });
  await host.dispose();
  host = new HostProcess(options);
  await host.handshake();
  await publish("v2", true);
  assert.deepEqual(await resolve(sessionId), { status: "exact", binding, latestVersion: "v2" });
  assert.deepEqual(await listKeys(), { keys: ["review"] });
  const child = (await host.call("session.fork", { sessionId })).session;
  assert.notEqual(child.id, sessionId);
  await publish("v2", false);
  assert.deepEqual(await resolve(child.id), { status: "upgraded", binding, latestVersion: "v2" });
  await host.call("plugins.revokePermissions", { id, permissions });
  assert.deepEqual(await resolve(sessionId), { status: "unavailable", binding, reason: "permission_revoked" });
  await assert.rejects(listKeys());
  assert.equal((await host.call("session.get", { id: sessionId })).session.messages[0].content, message.content);
  await host.call("plugins.uninstall", { id });
  assert.equal((await resolve(child.id)).reason, "plugin_uninstalled");
});

test("prompt experts use the live project, grants and pinned package on every turn", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const base = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-prompt-"));
  const path = join(base, "package");
  const options = { binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(base, "profile"), onStderr() {} };
  let host = new HostProcess(options);
  t.after(async () => { await host.dispose(); await rm(base, { recursive: true, force: true }); });
  const id = "demo.prompt";
  const permissions = ["agent.expert"];
  const binding = { pluginId: id, expertId: "review", boundVersion: "v1" };
  const v2 = { ...binding, boundVersion: "v2" };
  const label = "Review";
  const description = "Check changes";
  const projectPath = join(base, "workspace");
  await mkdir(projectPath);
  await mkdir(path);
  await writeFile(join(path, "index.js"), "throw Error('must never run');");
  const file = join(path, "prompt.md");
  await writeFile(file, "Review files.\n");
  const publish = async (latest, retain = true) => {
    const versions = { v2: { prompt: "Review inline." } };
    if (retain) versions.v1 = { promptFile: "prompt.md" };
    const manifest = { id, name: label, schemaVersion: 1, version: "1.0.0", main: "index.js", permissions,
      contributes: { experts: [
        { id: "review", label, description, latest, versions },
        { id: "mixed", label: "Mixed", latest: "v2", versions: { v1: { prompt: "old" }, v2: { prompt: "new", entry: "index.js" } } },
      ] } };
    assert.equal(validateManifest(manifest).ok, true);
    await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
  };
  const unavailable = { errorCode: "EXPERT_UNAVAILABLE" };
  const stale = { errorCode: "EXPERT_VERSION_STALE" };
  await publish("v1");
  await host.handshake();
  await host.call("plugins.loadDev", { path, grantedPermissions: permissions });
  const { session: ordinary } = await host.call("session.create", { projectPath });
  const { projects } = await host.call("projects.list", {});
  const projectId = String(projects.find(row => row.path === ordinary.projectPath).id);
  const list = () => host.call("experts.list", { projectId });
  const create = binding => host.call("experts.createPromptSession", { binding, projectPath, mode: "plan" });
  await host.call("plugins.setScope", { id, mode: "projects", projects: [ordinary.projectPath] });
  assert.deepEqual(await host.call("experts.list", { projectId: null }), { experts: [] });
  for (const invalid of [projectPath, 1, "99999999", "remote-project:1"]) {
    await assert.rejects(host.call("experts.list", { projectId: invalid }), { errorCode: "INVALID_PARAMS" });
  }
  await assert.rejects(host.call("experts.createPromptSession", { binding }), unavailable);
  await assert.rejects(host.call("experts.createPromptSession", { binding, projectPath: "remote-project:1" }), { errorCode: "INVALID_PARAMS" });
  const mixed = { binding: { pluginId: id, expertId: "mixed", boundVersion: "v2" }, label: "Mixed" };
  assert.deepEqual((await list()).experts.sort((a, b) => a.label.localeCompare(b.label)), [mixed, { binding, label, description }]);
  const { session } = await create(binding);
  assert.equal(session.mode, "plan");
  const turn = () => host.call("experts.forTurn", { sessionId: session.id });
  assert.deepEqual(await turn(), { expert: { binding, label, prompt: "Review files." } });
  await host.dispose();
  host = new HostProcess(options);
  await host.handshake();
  await publish("v2");
  assert.deepEqual((await list()).experts.sort((a, b) => a.label.localeCompare(b.label)), [mixed, { binding: v2, label, description }]);
  await assert.rejects(create(binding), stale);
  const next = await create(v2);
  assert.deepEqual(await host.call("experts.forTurn", { sessionId: next.session.id }),
    { expert: { binding: v2, label, prompt: "Review inline." } });
  await writeFile(file, "Updated prompt.");
  assert.deepEqual(await turn(), { expert: { binding, label, prompt: "Updated prompt." } });
  await host.call("plugins.setScope", { id, mode: "projects", projects: [] });
  assert.deepEqual(await list(), { experts: [] });
  await assert.rejects(turn(), unavailable);
  await host.call("plugins.setScope", { id, mode: "global" });
  await host.call("plugins.disable", { id });
  await assert.rejects(turn(), unavailable);
  assert.deepEqual(await list(), { experts: [] });
  await host.call("plugins.enable", { id });
  await rm(file);
  await assert.rejects(turn(), unavailable);
  await publish("v2", false);
  await assert.rejects(turn(), stale);
  await writeFile(file, "Restored.");
  await publish("v2");
  assert.deepEqual(await turn(), { expert: { binding, label, prompt: "Restored." } });
  await host.call("plugins.revokePermissions", { id, permissions });
  assert.deepEqual(await list(), { experts: [] });
  await assert.rejects(turn(), unavailable);
  await assert.rejects(create(v2), unavailable);
});
