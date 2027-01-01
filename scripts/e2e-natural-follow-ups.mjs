// Real private Host RPC retirement acceptance; disposable data, no model or Desktop.
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const { PROTOCOL_VERSION } = await import(pathToFileURL(join(root, "packages/shared/dist/index.js")));
const { HostProcess } = await import(pathToFileURL(join(root, "packages/host-runtime/dist/host-process.js")));
const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? "target/owner-input-validation/debug/asterdesk-host-core.exe");
const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "asterdesk-natural-follow-ups-retired-"));
const dataDir = join(dir, "data");
const questionText = "How is that thing going? Just asking once.";
let host;
let sessionId;

async function boot(clientName = "pi-host") {
  host = new HostProcess({
    binaryPath, dataDir,
    env: {
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, ASTERDESK_DATA_DIR: dataDir,
      PI_SCRATCH_DIR: dir, TEMP: dir, TMP: dir,
    },
    onStderr: text => process.stderr.write(text),
  });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName });
}
async function stop() {
  await host?.dispose();
  host = undefined;
}
const call = (method, params = {}) => host.call(`session.${method}`, { sessionId, ...params });
async function rejected(promise, errorCode, message) {
  await assert.rejects(promise, error => {
    assert.equal(error.errorCode, errorCode);
    assert.match(error.message, message);
    return true;
  });
}
async function append(id, content) {
  const { turnId } = await call("beginTurn");
  await call("appendOwnerUserMessage", {
    turnId, ownerOrigin: "desktop-owner",
    message: { id, role: "user", content, status: "complete", createdAt: "2000-01-01T00:00:00Z" },
  });
  await call("endTurn", { turnId, status: "completed", createNotification: false });
}
async function transcripts(path = dataDir) {
  const result = {};
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) Object.assign(result, await transcripts(child));
    else if (entry.name.endsWith(".jsonl")) result[child] = await readFile(child, "utf8");
  }
  return result;
}
// Python is only a stopped, disposable SQLite fixture boundary. Never open user data
// or change transcript bytes, the system clock or a production clock override.
function fixture(code) {
  assert.equal(host, undefined, "stop the Host before accessing the fixture DB");
  const prelude = `import json,pathlib,sqlite3,sys,time
root=pathlib.Path(sys.argv[1]).resolve()
files=list((root/'data').rglob('pi.sqlite'))
assert len(files)==1,files
path=files[0].resolve()
assert path.is_relative_to(root)
c=sqlite3.connect(path)
c.execute('PRAGMA foreign_keys=ON')
session=sys.argv[2]
`;
  const result = spawnSync("python", ["-c", prelude + code + "\nc.commit()\nc.close()\nprint(json.dumps(result))", dir, sessionId], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
function audit() {
  return fixture(`
tables=['assistant_follow_up_commits','assistant_follow_up_candidates',
'assistant_natural_follow_up_evidence','assistant_natural_follow_up_deliveries',
'assistant_natural_follow_up_budget','owner_inputs']
result={
 'version':c.execute('PRAGMA user_version').fetchone()[0],
 'authorization':c.execute('SELECT enabled,revision FROM assistant_follow_up_authorizations WHERE session_id=?',(session,)).fetchone(),
 'items':c.execute('SELECT id,status,revision FROM assistant_natural_follow_ups ORDER BY id').fetchall(),
 'cursors':c.execute('SELECT count(*) FROM assistant_follow_up_cursors').fetchone()[0],
 'history':{t:c.execute('SELECT * FROM '+t+' ORDER BY rowid').fetchall() for t in tables}}
`);
}
function assertRetired(state, revision, history) {
  assert.equal(state.version, 49);
  assert.deepEqual(state.authorization, [0, revision]);
  assert.deepEqual(state.items, [["asked-item", "asked", 0], ["pending-item", "cancelled", 1]]);
  assert.equal(state.cursors, 0);
  assert.deepEqual(state.history, history);
}
function rearmFixture(version, revision) {
  fixture(`
assert c.execute('UPDATE assistant_follow_up_authorizations SET enabled=1,revision=? WHERE session_id=?',(${revision},session)).rowcount==1
assert c.execute("UPDATE assistant_natural_follow_ups SET status='waiting',revision=0 WHERE id='pending-item'").rowcount==1
c.execute('INSERT INTO assistant_follow_up_cursors(session_id,authorization_revision,revision,last_processed_seq,pending_until_seq,last_user_message_at,next_run_at) SELECT ?,?,1,0,max(seq),1,1 FROM owner_inputs WHERE session_id=?',(session,${revision},session))
c.execute('PRAGMA user_version=${version}')
result=None
`);
}
function disabled(snapshot) {
  assert.equal(snapshot.sessionId, sessionId);
  assert.equal(snapshot.enabled, false);
  assert.equal(snapshot.nextCheckAt, null);
  assert.deepEqual(snapshot.items, []);
}
async function inert() {
  const snapshot = await call("naturalFollowUpSnapshot");
  disabled(snapshot);
  for (let i = 0; i < 2; i++) {
    const tick = await call("tickNaturalFollowUps", { questionText });
    disabled(tick);
    assert.equal(tick.revision, snapshot.revision);
    assert.deepEqual(tick.messages, []);
  }
  assert.deepEqual((await host.call("session.listDueFollowUps", {})).items, []);
  await rejected(call("getFollowUpCursor", { authorizationRevision: snapshot.revision }), "CONFLICT", /revision conflict/);
  await rejected(call("readFollowUpBatch", { authorizationRevision: snapshot.revision, cursorRevision: 0 }), "CONFLICT", /revision conflict/);
  await rejected(call("listFollowUpInputs", { revision: snapshot.revision }), "UNAUTHORIZED", /disabled/);
  // The remaining candidate checkpoint RPC is not an extraction/delivery API.
  // A well-formed proposal cannot commit against disabled legacy consent.
  await rejected(call("commitFollowUpBatch", {
    authorizationRevision: snapshot.revision, cursorRevision: 0, commitId: "retired-retry",
    candidates: [{ sourceSeq: 1, quote: "I plan to tidy my desk.", summary: "Synthetic plan" }],
  }), "CONFLICT", /revision conflict/);
  await rejected(call("actNaturalFollowUp", { id: "pending-item", operation: "cancel", expectedRevision: 0 }), "UNAUTHORIZED", /retired/);
  return snapshot;
}

try {
  await boot();
  ({ session: { id: sessionId } } = await host.call("session.create", { title: "Retired natural follow-ups", mode: "agent", projectId: null }));
  const initial = await call("naturalFollowUpSnapshot");
  disabled(initial);
  assert.equal(initial.revision, 0);
  assert.deepEqual(await call("getFollowUpAuthorization"), { enabled: false, revision: 0, enabledAfterSeq: 0 });
  for (const method of ["setNaturalFollowUpEnabled", "setFollowUpAuthorization"]) {
    await rejected(call(method, { enabled: true, expectedRevision: 0 }), "UNAUTHORIZED", /Legacy natural follow-ups are retired/);
    assert.equal((await call(method, { enabled: false, expectedRevision: 0 })).revision, 0);
    await rejected(call(method, { enabled: false, expectedRevision: 1 }), "CONFLICT", /revision conflict/);
  }
  await rejected(call("tickNaturalFollowUps", { questionText, now: Date.now() }), "INVALID_PARAMS", /unknown field/);
  await rejected(call("tickNaturalFollowUps", { questionText: " " }), "INVALID_PARAMS", /questionText/);
  console.log("PASS retirement controls: default/snapshot off, both enable paths rejected, disable CAS and strict tick fields");

  await append("old-source", "I plan to tidy my desk.");
  await append("pending-source", "我明天准备读书。");
  await call("appendMessage", { message: { id: "historical-question", role: "assistant", status: "complete", content: "How is that going?", createdAt: "2026-12-30T18:00:00Z" } });
  const historyBytes = await transcripts();
  assert.ok(Object.values(historyBytes).some(text => text.includes("historical-question")));
  await stop();
  fixture(`
assert c.execute('UPDATE owner_inputs SET created_at=? WHERE session_id=?',(int(time.time()*1000)-1900000,session)).rowcount==2
result=None
`);
  const fresh = audit();
  await boot();
  await inert();
  assert.deepEqual(await transcripts(), historyBytes);
  await stop();
  const afterTick = audit();
  assert.deepEqual(afterTick.history, fresh.history);
  assert.deepEqual(afterTick.items, []);
  assert.equal(afterTick.cursors, 0);
  for (const [table, rows] of Object.entries(afterTick.history)) assert.equal(rows.length, table === "owner_inputs" ? 2 : 0, table);
  console.log("PASS retired chain: aged trusted input cannot extract, checkpoint, schedule or deliver; transcript/receipts unchanged");

  // Seed historical rows and obsolete consent in the stopped fixture, never by
  // re-enabling the retired public API. Mirror the Host's v48 migration fixtures.
  fixture(`
c.execute('INSERT INTO assistant_follow_up_authorizations(session_id,enabled,revision,enabled_after_seq) VALUES(?,1,7,0) ON CONFLICT(session_id) DO UPDATE SET enabled=1,revision=7,enabled_after_seq=0',(session,))
c.execute("INSERT INTO assistant_follow_up_commits(session_id,commit_id,authorization_revision,authorization_after_seq,request_json,response_json,through_seq,cursor_revision) SELECT ?,'legacy',7,0,'{}','{}',max(seq),1 FROM owner_inputs WHERE session_id=?",(session,session))
for message,item,status in [('old-source','asked-item','asked'),('pending-source','pending-item','waiting')]:
 c.execute("INSERT INTO assistant_follow_up_candidates(id,session_id,commit_id,authorization_revision,authorization_after_seq,source_seq,quote,summary) SELECT ?,?,'legacy',7,0,i.seq,m.text,'legacy summary' FROM owner_inputs i JOIN messages m ON m.id=i.message_id WHERE i.message_id=?",(item,session,message))
 c.execute("INSERT INTO assistant_natural_follow_ups(id,session_id,authorization_revision,source_seq,quote,summary,status,created_at,due_at,expires_at,message_id) SELECT c.id,c.session_id,7,c.source_seq,c.quote,c.summary,?,o.created_at,1,9223372036854775807,? FROM assistant_follow_up_candidates c JOIN owner_inputs o ON o.seq=c.source_seq WHERE c.id=?",(status,'legacy-'+item,item))
 c.execute('INSERT INTO assistant_natural_follow_up_evidence(item_id,source_seq,quote,created_at) SELECT id,source_seq,quote,created_at FROM assistant_natural_follow_ups WHERE id=?',(item,))
c.execute("INSERT INTO assistant_natural_follow_up_deliveries(item_id,message_id,delivered_at) VALUES('asked-item','historical-question',1)")
c.execute("INSERT INTO assistant_natural_follow_up_budget(delivered_at,local_date,time_zone) VALUES(1,'1970-01-01','legacy')")
c.execute('INSERT INTO assistant_follow_up_cursors(session_id,authorization_revision,revision,last_processed_seq,pending_until_seq,last_user_message_at,next_run_at) SELECT ?,7,1,0,max(seq),1,1 FROM owner_inputs WHERE session_id=?',(session,session))
result=None
`);
  const legacyHistory = audit().history;
  await boot();
  assert.equal((await call("getFollowUpAuthorization")).enabled, true);
  await rejected(call("setNaturalFollowUpEnabled", { enabled: false, expectedRevision: 6 }), "CONFLICT", /revision conflict/);
  assert.equal((await call("getFollowUpAuthorization")).enabled, true);
  const revoked = await call("setNaturalFollowUpEnabled", { enabled: false, expectedRevision: 7 });
  disabled(revoked);
  assert.equal(revoked.revision, 8);
  assert.equal((await call("setFollowUpAuthorization", { enabled: false, expectedRevision: 8 })).revision, 8);
  await rejected(call("setFollowUpAuthorization", { enabled: false, expectedRevision: 7 }), "CONFLICT", /revision conflict/);
  await inert();
  await stop();
  assertRetired(audit(), 8, legacyHistory);
  console.log("PASS obsolete consent: stale disable rejected, exact CAS revokes consent/cancels waiting work and preserves historical ledgers");

  rearmFixture(49, 9);
  await boot();
  // Direct tick must fence obsolete in-process consent without relying on a
  // preceding snapshot or the schema-upgrade migration.
  const fenced = await call("tickNaturalFollowUps", { questionText });
  disabled(fenced);
  assert.deepEqual(fenced.messages, []);
  assert.equal(fenced.revision, 10);
  await inert();
  assert.deepEqual(await transcripts(), historyBytes);
  await stop();
  assertRetired(audit(), 10, legacyHistory);
  console.log("PASS direct legacy tick: cancels pending state idempotently, keeps asked history, never appends a question");

  rearmFixture(48, 11);
  for (let restart = 0; restart < 2; restart++) {
    await boot();
    assert.equal((await inert()).revision, 12);
    assert.deepEqual(await transcripts(), historyBytes);
    await stop();
    assertRetired(audit(), 12, legacyHistory);
  }
  fixture(`
backup=path.with_suffix('.sqlite.v48.bak')
assert backup.is_file(),backup
b=sqlite3.connect('file:'+backup.as_posix()+'?mode=ro',uri=True)
assert b.execute('PRAGMA user_version').fetchone()[0]==48
assert b.execute('SELECT enabled,revision FROM assistant_follow_up_authorizations WHERE session_id=?',(session,)).fetchone()==(1,11)
assert b.execute("SELECT status,revision FROM assistant_natural_follow_ups WHERE id='pending-item'").fetchone()==('waiting',0)
assert b.execute('SELECT count(*) FROM assistant_follow_up_cursors').fetchone()[0]==1
for table in ['assistant_follow_up_commits','assistant_follow_up_candidates','assistant_natural_follow_up_evidence','assistant_natural_follow_up_deliveries','assistant_natural_follow_up_budget','owner_inputs']:
 assert b.execute('SELECT * FROM '+table+' ORDER BY rowid').fetchall()==c.execute('SELECT * FROM '+table+' ORDER BY rowid').fetchall(),table
b.close()
result=None
`);
  console.log("PASS v48 -> v49 migration: pre-retirement backup, revision fences, retained transcript/receipts/evidence/delivery/budget, repeat restart stable");

  await boot("untrusted-plugin");
  for (const method of ["naturalFollowUpSnapshot", "setNaturalFollowUpEnabled", "actNaturalFollowUp", "tickNaturalFollowUps"]) {
    await rejected(call(method), "UNAUTHORIZED", /private owner input API/);
  }
  console.log("PASS private transport: untrusted clients cannot use legacy compatibility controls");
} finally {
  try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); }
}
