// Real private Host RPC acceptance; isolated data, no model or Desktop.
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
const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "asterdesk-natural-follow-ups-"));
let host;
async function boot(clientName = "pi-host") {
  host = new HostProcess({ binaryPath, dataDir: join(dir, "data"), env: { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, ASTERDESK_DATA_DIR: join(dir, "data"), PI_SCRATCH_DIR: dir }, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName });
}
async function stop() { await host?.dispose(); host = undefined; }
const questionText = "How is that thing you planned going? Just asking once; no reply is needed.";
let sessionId;
const call = (method, params = {}) => host.call(`session.${method}`, { sessionId, ...params });
async function append(id, content) {
  const { turnId } = await call("beginTurn");
  await call("appendOwnerUserMessage", { turnId, ownerOrigin: "desktop-owner", message: { id, role: "user", content, status: "complete", createdAt: "2000-01-01T00:00:00Z" } });
  await call("endTurn", { turnId, status: "completed", createNotification: false });
}
// Only the isolated DB receipt clock is changed, never messages or runtime clocks.
async function elapse(messageId, age) {
  await stop();
  const code = `import pathlib,sqlite3,sys,time
files=list(pathlib.Path(sys.argv[1]).rglob('pi.sqlite'));assert len(files)==1,files
c=sqlite3.connect(files[0]);assert c.execute('UPDATE owner_inputs SET created_at=? WHERE message_id=?',(int(time.time()*1000)-int(sys.argv[3]),sys.argv[2])).rowcount==1;c.commit();c.close()`;
  const result = spawnSync("python", ["-c", code, dir, messageId, String(age)], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  await boot();
}
async function transcriptMessages(path = join(dir, "data")) {
  const result = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) result.push(...await transcriptMessages(child));
    else if (entry.name.endsWith(".jsonl")) {
      for (const line of (await readFile(child, "utf8")).split("\n").filter(Boolean)) {
        const record = JSON.parse(line);
        if (record.type === "message") result.push(record);
      }
    }
  }
  return result;
}
try {
  await boot();
  ({ session: { id: sessionId } } = await host.call("session.create", { title: "Natural follow-up", mode: "agent", projectId: null }));
  let snapshot = await call("naturalFollowUpSnapshot");
  assert.equal(snapshot.enabled, false);
  assert.deepEqual(snapshot.items, []);
  snapshot = await call("setNaturalFollowUpEnabled", { enabled: true, expectedRevision: 0 });
  await append("cancel-source", "我打算读一会儿书。");
  await elapse("cancel-source", 700_000);
  assert.deepEqual((await call("naturalFollowUpSnapshot")).items, []); // snapshot cannot extract
  snapshot = await call("tickNaturalFollowUps", { questionText });
  assert.equal(snapshot.items[0].status, "waiting");
  assert.deepEqual(snapshot.messages, []);
  let item = snapshot.items[0];
  snapshot = await call("actNaturalFollowUp", { id: item.id, operation: "cancel", expectedRevision: item.revision });
  assert.equal(snapshot.items[0].status, "cancelled");
  await append("ask-source", "我准备整理书桌。");
  await elapse("ask-source", 1_900_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  item = snapshot.items.find(entry => entry.quote === "我准备整理书桌。");
  assert.ok(item);
  const now = new Date();
  const source = new Date(item.createdAt);
  const daytime = now.getHours() >= 8 && now.getHours() < 22 && source.toDateString() === now.toDateString();
  if (daytime) {
    assert.equal(item.status, "asked");
    assert.equal(snapshot.messages.length, 1);
    const [message] = snapshot.messages;
    assert.equal(message.id, `assistant-natural-followup:${item.id}`);
    assert.equal(message.content, questionText);
    assert.ok(!message.content.includes(item.quote));
    assert.equal((await transcriptMessages()).filter(entry => entry.id === message.id).length, 1);
    assert.deepEqual((await call("tickNaturalFollowUps", { questionText })).messages, []);
    await stop(); await boot();
    assert.deepEqual((await call("tickNaturalFollowUps", { questionText })).messages, []);
    await call("deleteMessage", { messageId: message.id });
    await stop(); await boot();
    assert.deepEqual((await call("tickNaturalFollowUps", { questionText })).messages, []);
    assert.equal((await transcriptMessages()).filter(entry => entry.id === message.id).length, 0);
    console.log("PASS natural follow-up delivery: one atomic message, terminal asked, tick/restart dedupe, deleted delivery never regenerated");
  } else {
    assert.deepEqual(snapshot.messages, []);
    assert.ok(["waiting", "expired"].includes(item.status));
    console.log("SKIP successful live delivery: Host-local clock is outside 08:00-22:00/source day; nighttime fail-closed verified (no clock override)");
  }
  await assert.rejects(call("tickNaturalFollowUps", { questionText, now: Date.now() }));
  snapshot = await call("naturalFollowUpSnapshot");
  snapshot = await call("setNaturalFollowUpEnabled", { enabled: false, expectedRevision: snapshot.revision });
  assert.deepEqual(snapshot.items, []);
  await stop(); await boot("untrusted-plugin");
  await assert.rejects(call("naturalFollowUpSnapshot"), /private owner input API/);
  console.log("PASS natural follow-ups: default-off opt-in, trusted source, deterministic idle/waiting, action CAS, strict fields and private transport");
} finally { await stop(); await rm(dir, { recursive: true, force: true }); }
