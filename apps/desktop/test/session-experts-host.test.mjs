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
  await assert.rejects(host.call("experts.createSession", { binding: { ...binding, boundVersion: "v2" } }));
  await assert.rejects(host.call("experts.createSession", { binding: { ...binding, sessionId: ordinary.id } }));
  const { session } = await host.call("experts.createSession", { binding, mode: "plan" });
  assert.equal(session.mode, "plan");
  const sessionId = session.id;
  const message = { id: "m1", role: "user", content: "Example", createdAt: "2026-01-01T00:00:00Z" };
  await host.call("session.appendMessage", { sessionId, message });
  await host.dispose();
  host = new HostProcess(options);
  await host.handshake();
  await publish("v2", true);
  assert.deepEqual(await resolve(sessionId), { status: "exact", binding, latestVersion: "v2" });
  const child = (await host.call("session.fork", { sessionId })).session;
  assert.notEqual(child.id, sessionId);
  await publish("v2", false);
  assert.deepEqual(await resolve(child.id), { status: "upgraded", binding, latestVersion: "v2" });
  await host.call("plugins.revokePermissions", { id, permissions });
  assert.deepEqual(await resolve(sessionId), { status: "unavailable", binding, reason: "permission_revoked" });
  assert.equal((await host.call("session.get", { id: sessionId })).session.messages[0].content, message.content);
  await host.call("plugins.uninstall", { id });
  assert.equal((await resolve(child.id)).reason, "plugin_uninstalled");
});
