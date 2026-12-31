// Isolated Host acceptance: no Desktop, model, notification or external channel.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.cwd();
const { PROTOCOL_VERSION } = await import(pathToFileURL(join(root, "packages/shared/dist/index.js")));
const { HostProcess } = await import(pathToFileURL(join(root, "packages/host-runtime/dist/host-process.js")));
const hostBin = resolve(process.env.ASTERDESK_HOST_BIN ?? "target/debug/asterdesk-host-core.exe");
const dir = await mkdtemp(join(tmpdir(), "asterdesk-follow-up-auth-"));
let host;
async function boot() {
  host = new HostProcess({ binaryPath: hostBin, dataDir: join(dir, "data"), env: { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, ASTERDESK_DATA_DIR: join(dir, "data"), PI_SCRATCH_DIR: dir }, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "pi-host" });
}
const get = (sessionId) => host.call("session.getFollowUpAuthorization", { sessionId });
const set = (sessionId, expectedRevision, enabled) => host.call("session.setFollowUpAuthorization", { sessionId, expectedRevision, enabled });
const list = (sessionId, revision, extra = {}) => host.call("session.listFollowUpInputs", { sessionId, revision, ...extra });
async function session() {
  const { session: { id: sessionId } } = await host.call("session.create", { title: "Follow-up", mode: "agent", projectPath: dir });
  const { turnId } = await host.call("session.beginTurn", { sessionId });
  return { sessionId, turnId };
}
async function append(ids, id, trusted = true) {
  return host.call(trusted ? "session.appendOwnerUserMessage" : "session.appendMessage", {
    ...ids, message: { id, role: "user", status: "complete", createdAt: "2026-12-31T12:00:00Z", content: id },
    ...(trusted ? { ownerOrigin: "desktop-owner" } : {}),
  });
}
try {
  await boot();
  const ids = await session();
  const other = await session();
  const sid = ids.sessionId;
  assert.deepEqual(await get(sid), { enabled: false, revision: 0, enabledAfterSeq: 0 });
  await append(ids, "before-consent");
  // Transcript and provenance sequences are different cursor domains.
  for (let i = 0; i < 12; i++) await append(ids, `generic-before-${i}`, false);
  await append(other, "other-session-before");
  await assert.rejects(list(sid, 0), /disabled/i);
  const enabled = await set(sid, 0, true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.revision, 1);
  assert.ok(enabled.enabledAfterSeq >= 1);
  assert.deepEqual(await list(sid, 1), { inputs: [], nextAfterSeq: enabled.enabledAfterSeq });
  await append(ids, "eligible");
  await append(ids, "automation", false);
  await host.dispose();
  await boot();
  assert.deepEqual(await get(sid), enabled);
  const page = await list(sid, 1, { limit: 1 });
  assert.deepEqual(page.inputs.map((x) => x.messageId), ["eligible"]);
  assert.deepEqual(await set(sid, 1, true), enabled);
  assert.equal((await list(sid, 1, { afterSeq: 0 })).inputs.length, 1);
  await assert.rejects(set(sid, 0, false), /revision conflict/i);
  await assert.rejects(list(sid, 0), /revision conflict/i);
  assert.deepEqual(await get(other.sessionId), { enabled: false, revision: 0, enabledAfterSeq: 0 });
  const revoked = await set(sid, 1, false);
  assert.equal(revoked.revision, 2);
  await assert.rejects(list(sid, 1), /disabled|revision conflict/i);
  Object.assign(ids, await host.call("session.beginTurn", { sessionId: sid }));
  await append(ids, "while-disabled");
  await host.dispose();
  await boot();
  assert.deepEqual(await get(sid), revoked);
  const again = await set(sid, 2, true);
  assert.equal(again.revision, 3);
  assert.ok(again.enabledAfterSeq > enabled.enabledAfterSeq);
  assert.deepEqual((await list(sid, 3)).inputs, []);
  Object.assign(ids, await host.call("session.beginTurn", { sessionId: sid }));
  await append(ids, "after-reenable");
  assert.deepEqual((await list(sid, 3)).inputs.map((x) => x.messageId), ["after-reenable"]);
  await assert.rejects(list(other.sessionId, 3), /revision conflict|disabled/i);
  const races = await Promise.allSettled([set(sid, 3, false), set(sid, 3, false)]);
  assert.equal(races.filter((x) => x.status === "fulfilled").length, 1);
  const current = await get(sid);
  assert.equal(current.revision, 4);
  await set(sid, 4, true);
  await host.call("session.endTurn", { ...ids, status: "completed" });
  await host.call("session.deleteMessage", { sessionId: sid, messageId: "after-reenable" });
  const rewritten = await get(sid);
  assert.equal(rewritten.enabled, false);
  assert.equal(rewritten.revision, 6);
  await assert.rejects(list(sid, 5), /disabled|revision conflict/i);
  await assert.rejects(host.call("session.setFollowUpAuthorization", { sessionId: sid, expectedRevision: -1, enabled: true }), /invalid|revision/i);
  await assert.rejects(host.call("session.setFollowUpAuthorization", { sessionId: sid, expectedRevision: 6, enabled: true, enabledAfterSeq: 0 }));
  await assert.rejects(list(sid, 6, { limit: 0 }));
  await assert.rejects(get("missing-session"));
  for (const method of ["getFollowUpAuthorization", "setFollowUpAuthorization", "listFollowUpInputs"]) {
    await assert.rejects(host.call(`plugin.session.${method}`, { pluginId: "test.follow-up", sessionId: sid, expectedRevision: 6, revision: 6, enabled: true }));
  }
  await host.dispose();
  host = new HostProcess({ binaryPath: hostBin, dataDir: join(dir, "data"), env: { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, ASTERDESK_DATA_DIR: join(dir, "data"), PI_SCRATCH_DIR: dir }, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "untrusted" });
  for (const method of ["getFollowUpAuthorization", "setFollowUpAuthorization", "listFollowUpInputs"]) {
    await assert.rejects(host.call(`session.${method}`, { sessionId: sid, expectedRevision: 6, revision: 6, enabled: true }), /private owner input API/);
  }
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "pi-host" });
  await assert.rejects(get(sid), /private owner input API/);
  console.log("PASS follow-up authorization: default-off, watermark, CAS, revoke, re-enable, restart, rewrite and private transport");
} finally {
  await host?.dispose();
  await rm(dir, { recursive: true, force: true });
}
