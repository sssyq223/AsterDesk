// Real Main + Host, no running desktop, model, channels or user profile.
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAssistantController } = await import("../apps/desktop/electron/main/services/assistant-controller.ts");
const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(process.env.CARGO_TARGET_DIR ?? "target",
  "debug", "asterdesk-host-core" + (process.platform === "win32" ? ".exe" : "")));
const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "assistant-series-"));
const dataDir = join(root, "data");
const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ASTERDESK_DATA_DIR: dataDir, PI_SCRATCH_DIR: root };
let now = new Date(2026, 9, 30, 9).getTime();
let host, api, interrupt;
const notices = [], failures = [];
async function open() {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
  await host.handshake();
  const bridge = { call(method, input) {
    if (method === interrupt) throw Error("simulated interruption: " + method);
    return host.call(method, input);
  } };
  api = createAssistantController({ dataDir, host: () => bridge, available: () => false,
    now: () => now, changed() {}, log: error => failures.push(error.message), collaboration: {},
    reminderDelivered: (_, message) => notices.push(message.id) });
}
async function close() {
  await api?.stop();
  await host?.dispose();
}
const ui = command => api.reminderFromUi(command);
const grant = async () => (await ui({ action: "listReminderSeriesPolicies" })).policies[0];
const feedback = async () => (await api.remoteSnapshot()).reminderCheckIns;
try {
  await mkdir(join(dataDir, "assistant"), { recursive: true });
  await open();
  const sessionId = (await host.call("session.create", { title: "Assistant", mode: "agent", projectPath: root })).session.id;
  await host.call("session.assistant.register", { sessionId });
  await writeFile(join(dataDir, "assistant", "controller.json"), JSON.stringify({ version: 1,
    primarySessionId: sessionId, sessions: [{ sessionId }], registrations: [], reports: [] }));
  await ui({ action: "create", requestId: "daily", text: "Drink water", recurrence: "daily",
    dueAt: new Date(now + 60_000).toISOString() });
  const before = await grant();
  assert.equal(before.enabled, false);
  const command = { ...before, action: "setReminderSeriesPolicy", enabled: true, requestId: "enable" };
  assert.equal((await ui(command)).outcome, "applied");
  assert.equal((await ui(command)).outcome, "replayed");
  assert.equal((await ui({ ...command, requestId: "old" })).outcome, "conflict");
  await api.tick();
  interrupt = "assistant.enrollReminderSeries";
  now += 120_000;
  await api.tick();
  assert.deepEqual(notices, ["assistant-reminder:" + before.id]);
  assert.equal((await feedback())[0].revision, 0);
  assert.ok(failures.some(text => text.includes(interrupt)), JSON.stringify(failures));
  failures.length = 0;
  interrupt = undefined;
  await close();
  now += 15 * 60_000;
  await open();
  await api.tick();
  const enrolled = (await feedback())[0];
  assert.equal(enrolled.followUp?.timeZone, before.timeZone);
  assert.equal(enrolled.followUp.nextAt, now + 15 * 60_000);
  assert.equal(enrolled.followUp.cutoffAt, now + 105 * 60_000);
  now += 15 * 60_000;
  await api.tick();
  assert.deepEqual(notices, ["assistant-reminder:" + before.id, "assistant-followup:1:" + before.id]);
  console.log("PASS restart repairs missed enrollment using actual delivery time; one first round");
  const next = await grant();
  assert.notEqual(next.id, before.id);
  assert.equal(next.enabled, true);
  interrupt = "assistant.setReminderSeriesPolicy";
  await assert.rejects(ui({ action: "cancel", id: next.id, revision: next.revision }), /simulated interruption/);
  interrupt = undefined;
  assert.deepEqual(await grant(), next);
  const disable = { id:next.id, revision:next.revision, policyRevision:next.policyRevision, timeZone:next.timeZone, enabled:false, action:"setReminderSeriesPolicy", requestId:"stop" };
  const active = (await feedback())[0];
  assert.equal(active.followUp.status, "active");
  assert.equal((await ui(disable)).outcome, "applied");
  const stopped = (await feedback())[0];
  assert.equal(stopped.revision, active.revision + 1);
  assert.equal(stopped.followUp.status, "finished");
  assert.equal(stopped.followUp.nextAt, 0);
  await close();
  await open();
  now += 80 * 60_000;
  await api.tick();
  assert.equal((await grant()).enabled, false);
  assert.equal((await grant()).id, next.id);
  assert.equal(notices.length, 2);
  assert.deepEqual(failures, []);
  console.log("PASS failed revocation preserves the schedule; stopping across restart suppresses the final round");

  assert.equal((await ui({ ...await grant(), action: "setReminderSeriesPolicy", enabled: true, requestId: "restart" })).outcome, "applied");
  const advanceDay = () => {
    const day = new Date(now);
    day.setDate(day.getDate() + 1);
    now = day.setHours(9, 2, 0, 0);
  };
  advanceDay();
  await api.tick();
  const messageId = "assistant-reminder:" + next.id;
  const occurrence = async () => (await feedback()).find(row => row.messageId === messageId);
  const today = await occurrence();
  assert.equal(today.followUp.status, "active");
  assert.equal(today.skipped, false);
  const skip = { action: "setReminderFollowUp", operation: "skip", messageId,
    expectedRevision: today.revision, requestId: "skip_today" };
  assert.equal((await ui(skip)).outcome, "applied");
  await close();
  await open();
  assert.equal((await ui(skip)).outcome, "replayed");
  assert.equal((await ui({ ...skip, operation: "snooze", requestId: "old_phone" })).outcome, "conflict");
  now += 111 * 60_000;
  await api.tick();
  const skipped = await occurrence();
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.checked, false);
  assert.equal(skipped.followUp.nextAt, 0);
  assert.equal(notices.length, 3);
  const tomorrow = await grant();
  assert.equal(tomorrow.enabled, true);
  advanceDay();
  await api.tick();
  const following = (await feedback()).find(row => row.messageId === "assistant-reminder:" + tomorrow.id);
  assert.equal(following.followUp.status, "active");
  assert.equal(following.skipped, false);
  now += 30 * 60_000;
  await api.tick();
  assert.deepEqual(notices.slice(2), [messageId, following.messageId, "assistant-followup:1:" + tomorrow.id]);
  assert.equal((await ui({ action: "setReminderCheckIn", checked: true, messageId,
    expectedRevision: skipped.revision, requestId: "correct" })).outcome, "applied");
  const corrected = await occurrence();
  assert.equal(corrected.checked, true);
  assert.equal(corrected.skipped, false);
  assert.equal(corrected.followUp.status, "finished");
  assert.deepEqual(failures, []);
  console.log("PASS skip survives restart and stale snooze; next occurrence still follows up; correction checks in");

  const oneRound = {rounds:1, firstMinutes:180, finalMinutes:180, cutoffMinutes:240};
  const twoRounds = {rounds:2, firstMinutes:15, finalMinutes:45, cutoffMinutes:60};
  const configure = async (policy, settings, requestId) => ui({
    action:'setReminderSeriesPolicy', id:policy.id, revision:policy.revision,
    policyRevision:policy.policyRevision, enabled:true, timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone, settings, requestId,
  });
  let upcoming = await grant();
  assert.deepEqual(upcoming.settings, {rounds:2,firstMinutes:30,finalMinutes:110,cutoffMinutes:120});
  assert.equal((await configure(upcoming,oneRound,'custom_one')).outcome,'applied');
  await close(); await open();
  upcoming = await grant();
  assert.deepEqual(upcoming.settings,oneRound);
  advanceDay();
  await api.tick();
  let delivered = (await feedback()).find(e=>e.messageId==='assistant-reminder:'+upcoming.id);
  assert.equal(delivered.configurable,true);
  assert.equal(delivered.followUp.rounds,1);
  const originalNotices=notices.length;
  now += 150*60_000;
  await close(); await open();
  delivered=(await feedback()).find(e=>e.messageId===delivered.messageId);
  assert.equal(delivered.followUp.status,'active');
  assert.equal((await ui({action:'setReminderFollowUp',operation:'snooze',messageId:delivered.messageId,
    expectedRevision:delivered.revision,requestId:'single_early_snooze'})).outcome,'applied');
  now += 10*60_000;
  await api.tick();
  assert.deepEqual(notices.slice(originalNotices),['assistant-followup:2:'+upcoming.id]);
  delivered=(await feedback()).find(e=>e.messageId===delivered.messageId);
  assert.equal(delivered.followUp.sent,1);
  assert.equal(delivered.followUp.status,'finished');
  assert.notEqual(delivered.followUp.skippedFirst,true);
  now += 30*60_000; await api.tick();
  assert.equal(notices.length,originalNotices+1);
  console.log('PASS custom single round survives restart and early snooze consumes the final slot once');

  upcoming=await grant();
  assert.equal((await configure(upcoming,twoRounds,'custom_two')).outcome,'applied');
  await close(); await open();
  upcoming=await grant(); assert.deepEqual(upcoming.settings,twoRounds);
  advanceDay(); await api.tick();
  delivered=(await feedback()).find(e=>e.messageId==='assistant-reminder:'+upcoming.id);
  assert.equal(delivered.followUp.finalAt-delivered.followUp.nextAt,30*60_000);
  const replaceNotices=notices.length;
  const nextPolicy=await grant();
  assert.equal((await configure(nextPolicy,oneRound,'replace_active')).outcome,'applied');
  delivered=(await feedback()).find(e=>e.messageId===delivered.messageId);
  assert.equal(delivered.followUp.status,'finished');
  now+=50*60_000; await api.tick();
  assert.equal(notices.length,replaceNotices);
  const stop=await grant();
  assert.equal((await ui({action:'setReminderSeriesPolicy',id:stop.id,revision:stop.revision,
    policyRevision:stop.policyRevision,enabled:false,requestId:'custom_stop',timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone})).outcome,'applied');
  assert.equal((await api.snapshot()).reminders.find(r=>r.id===stop.id).state,'scheduled');
  const cancelled=await ui({action:'cancel',id:stop.id,revision:stop.revision});
  assert.equal(cancelled.reminder.state,'cancelled');
  console.log('PASS replacement stops active automatic follow-ups; stopping follow-ups preserves the plan until cancellation');
  assert.deepEqual(failures,[]);
} finally {
  await close();
  await rm(root, { recursive: true, force: true });
}
