// Isolated candidate-result acceptance. No model, Desktop, notification or channel.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
const root = process.cwd();
const { PROTOCOL_VERSION } = await import(pathToFileURL(join(root, "packages/shared/dist/index.js")));
const { HostProcess } = await import(pathToFileURL(join(root, "packages/host-runtime/dist/host-process.js")));
const hostBin = resolve(process.env.ASTERDESK_HOST_BIN ?? "target/debug/asterdesk-host-core.exe");
const dir = await mkdtemp(join(tmpdir(), "asterdesk-follow-up-candidates-"));
let host;
async function boot(clientName = "pi-host") {
  host = new HostProcess({ binaryPath: hostBin, dataDir: join(dir, "data"), env: { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, ASTERDESK_DATA_DIR: join(dir, "data"), PI_SCRATCH_DIR: dir }, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName });
}
async function stop() { await host?.dispose(); host = undefined; }
async function append(ids, id) {
  await host.call("session.appendOwnerUserMessage", { ...ids, message: { id, role: "user", status: "complete", createdAt: "2000-01-01T00:00:00Z", content: id }, ownerOrigin: "desktop-owner" });
}
// Change only the isolated receipt clock while Host is stopped. Never rewrite messages.
async function elapseIdle() {
  await stop();
  const code = `import pathlib,sqlite3,sys,time
matches=[]
for p in pathlib.Path(sys.argv[1]).rglob('*'):
 if p.is_file() and p.suffix in ('.sqlite','.db','.sqlite3'):
  c=sqlite3.connect(p)
  if c.execute("SELECT count(*) FROM sqlite_master WHERE name='owner_inputs'").fetchone()[0]: matches.append(p)
  c.close()
assert len(matches)==1,matches
c=sqlite3.connect(matches[0]);c.execute('UPDATE owner_inputs SET created_at=?',(int(time.time()*1000)-700000,));c.commit();c.close()
`;
  const result = spawnSync("python", ["-c", code, dir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  await boot();
}
const authParams = (sessionId, authorizationRevision) => ({ sessionId, authorizationRevision });
try {
  await boot();
  const { session: { id: sessionId } } = await host.call("session.create", { title: "Candidate checkpoint", mode: "agent", projectId: null });
  const ids = { sessionId, ...(await host.call("session.beginTurn", { sessionId })) };
  const authorization = await host.call("session.setFollowUpAuthorization", { sessionId, expectedRevision: 0, enabled: true });
  const auth = authParams(sessionId, authorization.revision);
  await append(ids, "candidate-source-one");
  let cursor = await host.call("session.getFollowUpCursor", auth);
  const early = { ...auth, cursorRevision: cursor.revision, commitId: "too-early", candidates: [] };
  await assert.rejects(host.call("session.commitFollowUpBatch", early), /idle|due|ready/i);
  await elapseIdle();
  cursor = await host.call("session.getFollowUpCursor", auth);
  const batch = await host.call("session.readFollowUpBatch", { ...auth, cursorRevision: cursor.revision });
  assert.equal(batch.page.inputs.length, 1);
  const sourceSeq = batch.page.inputs[0].seq;
  const request = { ...auth, cursorRevision: cursor.revision, commitId: "first-result", candidates: [{ sourceSeq, quote: "source-one", summary: "Untrusted proposal for later review" }] };
  await assert.rejects(host.call("session.commitFollowUpBatch", { ...request, candidates: [{ sourceSeq, quote: "not-present", summary: "Fabricated evidence" }] }), /quote|evidence|source/i);
  assert.deepEqual(await host.call("session.getFollowUpCursor", auth), cursor);
  const committed = await host.call("session.commitFollowUpBatch", request);
  assert.equal(committed.throughSeq, batch.page.nextAfterSeq);
  assert.equal(committed.candidateIds.length, 1);
  assert.deepEqual(await host.call("session.commitFollowUpBatch", request), committed);
  await assert.rejects(host.call("session.commitFollowUpBatch", { ...request, candidates: [] }), /conflict|different|reuse/i);
  let items = (await host.call("session.listFollowUpCandidates", auth)).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].status, "candidate");
  assert.equal(items[0].quote, "source-one");
  cursor = await host.call("session.getFollowUpCursor", auth);
  assert.equal(cursor.lastProcessedSeq, committed.throughSeq);
  assert.equal(cursor.nextRunAt, null);
  await stop(); await boot();
  assert.deepEqual(await host.call("session.commitFollowUpBatch", request), committed);
  assert.deepEqual((await host.call("session.listFollowUpCandidates", auth)).items, items);
  const nextIds = { sessionId, ...(await host.call("session.beginTurn", { sessionId })) };
  await append(nextIds, "candidate-source-two");
  const staleCursor = await host.call("session.getFollowUpCursor", auth);
  await append(nextIds, "candidate-source-three");
  await elapseIdle();
  await assert.rejects(host.call("session.commitFollowUpBatch", { ...auth, cursorRevision: staleCursor.revision, commitId: "stale-result", candidates: [] }), /revision|conflict/i);
  cursor = await host.call("session.getFollowUpCursor", auth);
  const empty = await host.call("session.commitFollowUpBatch", { ...auth, cursorRevision: cursor.revision, commitId: "no-candidate-result", candidates: [] });
  assert.equal(empty.candidateIds.length, 0);
  assert.equal((await host.call("session.getFollowUpCursor", auth)).lastProcessedSeq, empty.throughSeq);
  assert.equal((await host.call("session.listFollowUpCandidates", auth)).items.length, 1);
  const disabled = await host.call("session.setFollowUpAuthorization", { sessionId, expectedRevision: authorization.revision, enabled: false });
  await assert.rejects(host.call("session.commitFollowUpBatch", request));
  const enabled = await host.call("session.setFollowUpAuthorization", { sessionId, expectedRevision: disabled.revision, enabled: true });
  await assert.rejects(host.call("session.commitFollowUpBatch", request));
  assert.deepEqual((await host.call("session.listFollowUpCandidates", authParams(sessionId, enabled.revision))).items, []);
  await assert.rejects(host.call("session.listFollowUpCandidates", { ...authParams(sessionId, enabled.revision), limit: 201 }));
  await stop(); await boot("untrusted-plugin");
  await assert.rejects(host.call("session.listFollowUpCandidates", authParams(sessionId, enabled.revision)), /private owner input API/);
  await assert.rejects(host.call("session.commitFollowUpBatch", request), /private owner input API/);
  console.log("PASS follow-up results: due gating, source quote validation, atomic checkpoint, idempotent restart retry, empty result, new-input fencing, epoch retirement and private transport");
} finally { await stop(); await rm(dir, { recursive: true, force: true }); }
