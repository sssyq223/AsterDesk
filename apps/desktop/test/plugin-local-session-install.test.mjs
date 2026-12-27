import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { HostProcess } from "@asterdesk/host-runtime";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createLocalPluginInstaller } = await import("../electron/main/services/plugin-local-install.ts");
const grants = ["session.read.history", "session.update.all", "session.delete.all", "projects.read", "session.autoTitle",
  "agent.expert", "net.anyHost", "session.artifacts.read", "session.artifacts.preview"];
const identity = { id: "demo.history", version: "1.0.0" };
const archive = "plugins.installFromPackage";
const directory = "plugins.installFromPath";
const shasum = "a".repeat(64);

test("a canceled grant aborts the entire local install; approved archives pin identity, bytes and permissions", async () => {
  const requests = [];
  const prompts = [];
  let count = 1;
  const permissions = ["session.read.all", ...grants];
  const host = { async call(method, body) {
    requests.push({ method, body });
    return body.reviewOnly ? { review: { ...identity, permissions, shasum } } : { result: { plugin: identity } };
  } };
  const install = createLocalPluginInstaller(() => host, () => "en", async options => {
    prompts.push(options);
    return { response: count-- > 0 ? 1 : 0 };
  });
  const path = "demo.piplug";
  assert.equal(await install(archive, path), null);
  assert.equal(prompts.length, 2);
  assert.deepEqual(requests, [{ method: archive, body: { path, reviewOnly: true } }]);
  count = grants.length;
  prompts.length = 0;
  assert.deepEqual(await install(archive, path), { result: { plugin: identity } });
  assert.equal(prompts.length, grants.length);
  for (const [i, options] of prompts.entries()) {
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.ok(options.detail.includes(grants[i]));
    assert.ok(options.detail.includes(identity.id));
    assert.ok(!options.message.includes("undefined"));
  }
  assert.deepEqual(requests.at(-1), { method: archive, body: {
    path, enable: true, expectedPluginId: identity.id, expectedVersion: identity.version,
    grantedPermissions: permissions, expectedShasum: shasum,
  } });
});

test("declining project listing alone prevents a local folder install", async () => {
  const host = { async call(method, body) {
    assert.equal(method, directory);
    assert.equal(body.reviewOnly, true);
    return { review: { ...identity, permissions: ["project.create", "projects.read"] } };
  } };
  const install = createLocalPluginInstaller(() => host, () => "en", async options => {
    assert.match(options.detail, /projects\.read/);
    assert.match(options.detail, /paths/);
    return { response: 0 };
  });
  assert.equal(await install(directory, "demo"), null);
});

test("declining automatic titles after approving project discovery still cancels the install", async () => {
  const host = { async call(_, body) {
    assert.equal(body.reviewOnly, true);
    return { review: { ...identity, permissions: ["projects.read", "session.autoTitle"] } };
  } };
  const install = createLocalPluginInstaller(() => host, () => "en", async options => {
    if (options.detail.includes("projects.read")) return { response: 1 };
    assert.match(options.detail, /session\.autoTitle/);
    assert.match(options.detail, /1000.*500/);
    assert.match(options.detail, /manual/i);
    assert.match(options.detail, /separate permission/i);
    return { response: 0 };
  });
  assert.equal(await install(directory, "demo"), null);
});

test("declining snapshot content after accepting artifact paths cancels installation", async () => {
  const permissions = ["session.artifacts.read", "session.artifacts.preview"];
  const host = { async call(_, body) {
    assert.equal(body.reviewOnly, true);
    return { review: { ...identity, permissions } };
  } };
  const prompts = [];
  const install = createLocalPluginInstaller(() => host, () => "en", async options => {
    prompts.push(options.detail);
    return { response: prompts.length === 1 ? 1 : 0 };
  });
  assert.equal(await install(directory, "demo"), null);
  assert.match(prompts[0], /paths.*session\.artifacts\.read/s);
  assert.match(prompts[1], /contents.*save.*session\.artifacts\.preview/s);
});

test("legacy grants do not imply history; a host change invalidates even an approved review", async () => {
  const permissions = ["session.read.all", "session.read.own"];
  let approvals = 0;
  let commits = 0;
  let host = { async call(_, body) {
    if (body.reviewOnly) return { review: { ...identity, permissions } };
    commits++;
    assert.equal(body.grantedPermissions, undefined);
    return { result: { plugin: identity } };
  } };
  const install = createLocalPluginInstaller(() => host, () => "zh-CN", async () => {
    approvals++;
    host = null;
    return { response: 1 };
  });
  await install(directory, "demo");
  assert.equal(approvals, 0);
  permissions.push(grants[0]);
  await assert.rejects(install(directory, "demo"), /Host changed/);
  assert.equal(commits, 1);
});

test("real host checks reviewed local plugin identity before persisting grants across restart", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const base = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "history-install-"));
  const path = join(base, "fixture");
  const options = { binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(base, "host"), onStderr() {} };
  let host = new HostProcess(options);
  t.after(async () => { await host.dispose(); await rm(base, { recursive: true, force: true }); });
  await mkdir(path);
  const manifest = { ...identity, name: "History", schemaVersion: 1, main: "index.cjs", permissions: grants };
  const writeManifest = version => writeFile(join(path, "manifest.json"), JSON.stringify({ ...manifest, version }));
  await writeManifest(identity.version);
  await writeFile(join(path, "index.cjs"), "module.exports = {};");
  await host.handshake();
  await assert.rejects(host.call("plugins.loadDev", { path }));
  let replace = true;
  const install = createLocalPluginInstaller(() => host, () => "en", async () => {
    if (replace) await writeManifest("1.0.1");
    return { response: 1 };
  });
  await assert.rejects(install(directory, path));
  assert.ok(!(await host.call("plugins.list")).plugins.some(p => p.id === identity.id));
  replace = false;
  const result = await install(directory, path);
  assert.equal(result.result.plugin.version, "1.0.1");
  await host.dispose();
  host = new HostProcess(options);
  await host.handshake();
  const row = (await host.call("plugins.list")).plugins.find(p => p.id === identity.id);
  assert.deepEqual([...row.permissions].sort(), [...grants].sort());
});
