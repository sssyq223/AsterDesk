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
  // A real RPC path for tomorrow -> unrelated chat -> explicit revision -> completion.
  assert.equal(snapshot.rateLimit.dailyLimit, 1);
  assert.equal(snapshot.rateLimit.minGapMinutes, 60);
  await append("tomorrow-source", "我明天准备整理书桌。");
  await elapse("tomorrow-source", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  let dated = snapshot.items.find(entry => entry.quote === "我明天准备整理书桌。");
  assert.ok(dated);
  assert.equal(dated.status, "waiting");
  const original = structuredClone(dated);
  const receiptDay = new Date(dated.createdAt);
  receiptDay.setDate(receiptDay.getDate() + 1);
  const localDate = value => `${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,"0")}-${String(value.getDate()).padStart(2,"0")}`;
  assert.equal(dated.targetDate, localDate(receiptDay));
  assert.equal(new Date(dated.dueAt).getHours(), 18);
  assert.equal(new Date(dated.windowEndsAt).getHours(), 21);
  assert.ok(dated.timeZone);
  assert.deepEqual(snapshot.messages, []);
  await append("ordinary-chat", "今天的天空是蓝色的。");
  // The unprocessed-input barrier must hold even though ordinary chat preserves the plan.
  snapshot = await call("tickNaturalFollowUps", { questionText });
  assert.deepEqual(snapshot.messages, []);
  await elapse("ordinary-chat", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  dated = snapshot.items.find(entry => entry.id === original.id);
  assert.equal(dated.status, "waiting");
  assert.equal(dated.dueAt, original.dueAt);
  assert.equal(dated.revision, original.revision);
  await stop(); await boot();
  snapshot = await call("naturalFollowUpSnapshot");
  assert.deepEqual(snapshot.items.find(entry => entry.id === original.id), dated);
  await append("reschedule-chat", "改到后天。");
  await elapse("reschedule-chat", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  dated = snapshot.items.find(entry => entry.id === original.id);
  assert.equal(dated.status, "waiting");
  assert.ok(dated.revision > original.revision);
  assert.equal(dated.quote, original.quote);
  assert.ok(dated.targetDate > original.targetDate);
  await append("ambiguous-chat", "他已经完成了。");
  await elapse("ambiguous-chat", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  assert.equal(snapshot.items.find(entry => entry.id === original.id).status, "waiting");
  await append("complete-chat", "已经完成。");
  await elapse("complete-chat", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  assert.equal(snapshot.items.find(entry => entry.id === original.id).status, "completed");
  await append("tomorrow-cancel-source", "我准备明天读书。");
  await elapse("tomorrow-cancel-source", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  const toCancel = snapshot.items.find(entry => entry.quote === "我准备明天读书。");
  assert.equal(toCancel.status, "waiting");
  await append("cancel-chat", "取消了。");
  await elapse("cancel-chat", 700_000);
  snapshot = await call("tickNaturalFollowUps", { questionText });
  assert.equal(snapshot.items.find(entry => entry.id === toCancel.id).status, "cancelled");
  console.log("PASS dated intention: persisted next-day 18:00-21:00 window, ordinary chat continuity, restart, unambiguous reschedule/complete/cancel");
  await append("cancel-source", "我打算读一会儿书。");
  await elapse("cancel-source", 700_000);
  assert.ok(!(await call("naturalFollowUpSnapshot")).items.some(entry => entry.quote === "我打算读一会儿书。")); // snapshot cannot extract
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
    await call("deleteMessage", { messageId: "ask-source" });
    await stop(); await boot();
    // Deleting source/delivery, changing consent epoch and restart cannot erase today's budget.
    assert.equal((await call("naturalFollowUpSnapshot")).rateLimit.deliveredToday, 1);
    let consent = await call("naturalFollowUpSnapshot");
    consent = await call("setNaturalFollowUpEnabled", { enabled: false, expectedRevision: consent.revision });
    await call("setNaturalFollowUpEnabled", { enabled: true, expectedRevision: consent.revision });
    await append("budget-source", "我准备练字。");
    await elapse("budget-source", 1_900_000);
    const limited = await call("tickNaturalFollowUps", { questionText });
    assert.deepEqual(limited.messages, []);
    assert.equal(limited.rateLimit.deliveredToday, 1);
    assert.ok(limited.rateLimit.nextAllowedAt > Date.now());
    assert.equal(limited.items.find(entry => entry.quote === "我准备练字。").status, "waiting");
    console.log("PASS natural rate limit: source/message deletion, consent epoch and Host restart preserve daily budget");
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
