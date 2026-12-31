// Isolated Host idle-cursor acceptance. No model, Desktop, notification or channel.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.cwd();
const { PROTOCOL_VERSION } = await import(pathToFileURL(join(root, "packages/shared/dist/index.js")));
const { HostProcess } = await import(pathToFileURL(join(root, "packages/host-runtime/dist/host-process.js")));
const hostBin = resolve(process.env.ASTERDESK_HOST_BIN ?? "target/debug/asterdesk-host-core.exe");
const dir = await mkdtemp(join(tmpdir(), "asterdesk-follow-up-cursors-"));
let host;
async function boot(clientName = "pi-host") {
  host = new HostProcess({ binaryPath: hostBin, dataDir: join(dir, "data"), env: { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, ASTERDESK_DATA_DIR: join(dir, "data"), PI_SCRATCH_DIR: dir }, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName });
}
const get = (sessionId, authorizationRevision) => host.call("session.getFollowUpCursor", { sessionId, authorizationRevision });
const set = (sessionId, expectedRevision, enabled) => host.call("session.setFollowUpAuthorization", { sessionId, expectedRevision, enabled });
const batch = (sessionId, cursor, extra = {}) => host.call("session.readFollowUpBatch", { sessionId, authorizationRevision: cursor.authorizationRevision, cursorRevision: cursor.revision, ...extra });
async function append(ids, id, trusted = true) {
  return host.call(trusted ? "session.appendOwnerUserMessage" : "session.appendMessage", { ...ids, message: { id, role: "user", status: "complete", createdAt: "2000-01-01T00:00:00Z", content: id }, ...(trusted ? { ownerOrigin: "desktop-owner" } : {}) });
}
try {
  await boot();
  const { session: { id: sessionId } } = await host.call("session.create", { title: "Idle cursor", mode: "agent", projectPath: dir });
  let ids = { sessionId, ...(await host.call("session.beginTurn", { sessionId })) };
  await append(ids, "before-enable");
  const auth = await set(sessionId, 0, true);
  const empty = await get(sessionId, auth.revision);
  assert.equal(empty.lastProcessedSeq, auth.enabledAfterSeq);
  assert.equal(empty.pendingUntilSeq, auth.enabledAfterSeq);
  assert.equal(empty.nextRunAt, null);
  assert.deepEqual(await host.call("session.listDueFollowUps", {}), { items: [] });
  const started = Date.now();
  await append(ids, "first-eligible");
  const first = await get(sessionId, auth.revision);
  assert.ok(first.pendingUntilSeq > empty.pendingUntilSeq);
  assert.equal(first.lastProcessedSeq, empty.lastProcessedSeq);
  assert.ok(first.lastUserMessageAt >= started);
  assert.equal(first.nextRunAt - first.lastUserMessageAt, 600000);
  await append(ids, "first-eligible");
  await append(ids, "generic-not-owner", false);
  assert.deepEqual(await get(sessionId, auth.revision), first);
  const one = await batch(sessionId, first, { limit: 1 });
  assert.deepEqual(one.page.inputs.map(x => x.messageId), ["first-eligible"]);
  assert.equal(one.page.nextAfterSeq, first.pendingUntilSeq);
  assert.deepEqual(await get(sessionId, auth.revision), first); // Reads never acknowledge work.
  await append(ids, "second-eligible");
  await assert.rejects(batch(sessionId, first), /revision conflict/i);
  const second = await get(sessionId, auth.revision);
  const p1 = await batch(sessionId, second, { limit: 1 });
  const p2 = await batch(sessionId, second, { afterSeq: p1.page.nextAfterSeq, limit: 1 });
  assert.deepEqual([...p1.page.inputs, ...p2.page.inputs].map(x => x.messageId), ["first-eligible", "second-eligible"]);
  assert.ok(p2.page.nextAfterSeq <= second.pendingUntilSeq);
  await host.dispose();
  await boot();
  assert.deepEqual(await get(sessionId, auth.revision), second); // Restart does not postpone idle time.
  assert.deepEqual(await host.call("session.listDueFollowUps", {}), { items: [] });
  const disabled = await set(sessionId, auth.revision, false);
  await assert.rejects(get(sessionId, auth.revision), /disabled|revision conflict/i);
  ids = { sessionId, ...(await host.call("session.beginTurn", { sessionId })) };
  await append(ids, "disabled-input");
  const again = await set(sessionId, disabled.revision, true);
  const restarted = await get(sessionId, again.revision);
  assert.equal(restarted.lastProcessedSeq, again.enabledAfterSeq);
  assert.equal(restarted.nextRunAt, null);
  assert.deepEqual((await batch(sessionId, restarted)).page.inputs, []);
  await append(ids, "current-epoch");
  await host.call("session.endTurn", { ...ids, status: "completed" });
  await host.call("session.deleteMessage", { sessionId, messageId: "current-epoch" });
  await assert.rejects(get(sessionId, again.revision), /disabled|revision conflict/i);
  await assert.rejects(host.call("session.listDueFollowUps", { now: Number.MAX_SAFE_INTEGER }));
  await assert.rejects(host.call("session.listDueFollowUps", { limit: null }));
  await assert.rejects(host.call("session.listDueFollowUps", { limit: 201 }));
  await assert.rejects(host.call("session.getFollowUpCursor", { sessionId, authorizationRevision: -1 }));
  await assert.rejects(host.call("session.readFollowUpBatch", { sessionId, authorizationRevision: again.revision, cursorRevision: 0, afterSeq: null }));
  for (const method of ["getFollowUpCursor", "listDueFollowUps", "readFollowUpBatch"]) {
    await assert.rejects(host.call(`plugin.session.${method}`, {}));
  }
  await host.dispose();
  await boot("untrusted");
  for (const method of ["getFollowUpCursor", "listDueFollowUps", "readFollowUpBatch"]) {
    await assert.rejects(host.call(`session.${method}`, {}), /private owner input API/);
  }
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "pi-host" });
  await assert.rejects(host.call("session.listDueFollowUps", {}), /private owner input API/);
  console.log("PASS idle cursors: atomic registration, host clock, bounded batch, revision fencing, restart, revoke, re-enable, history rewrite and private transport");
} finally {
  await host?.dispose();
  await rm(dir, { recursive: true, force: true });
}
