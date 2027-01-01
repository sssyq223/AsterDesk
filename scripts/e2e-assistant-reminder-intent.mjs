// Real disposable Host + reminder controller; no Desktop, model or notification.
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "../packages/shared/dist/index.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAssistantController } = await import("../apps/desktop/electron/main/services/assistant-controller.ts");
const { assistantReminderTurn } = await import("../apps/desktop/electron/main/runtime/assistant-reminder-turn.ts");
const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(process.env.CARGO_TARGET_DIR ?? "target", "debug",
  "asterdesk-host-core" + (process.platform === "win32" ? ".exe" : "")));
const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "reminder-intent-host-"));
const dataDir = join(root, "data");
const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ASTERDESK_DATA_DIR: dataDir, PI_SCRATCH_DIR: root };
let host, turnId, sessionId;
try {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "pi-host" });
  sessionId = (await host.call("session.create", { title: "Reminder intent fixture", mode: "agent" })).session.id;
  await host.call("session.assistant.register", { sessionId });
  await mkdir(join(dataDir, "assistant"), { recursive: true });
  await writeFile(join(dataDir, "assistant", "controller.json"), JSON.stringify({ version: 2, primarySessionId: sessionId,
    sessions: [{ sessionId }], registrations: [], reports: [], wake: { enabled: true, paused: true, revision: 0,
      waiting: false, silentCount: 0, day: "2027-01-01", timeZone: "Asia/Shanghai", used: 0 } }));
  const activeTurns = new Map(), calls = new Map();
  const key = (session, call) => `${session}:${call}`;
  const controller = createAssistantController({ dataDir, host: () => host, available: () => false,
    changed() {}, log(error) { throw error; }, collaboration: {},
    getReminderTurn: (session, call) => assistantReminderTurn(activeTurns.get(session), calls.get(key(session, call))) });
  const owner = async (content, id, trusted = true) => {
    if (turnId) await host.call("session.endTurn", { sessionId, turnId, status: "completed" });
    ({ turnId } = await host.call("session.beginTurn", { sessionId }));
    activeTurns.set(sessionId, turnId);
    await host.call(trusted ? "session.appendOwnerUserMessage" : "session.appendMessage", {
      sessionId, turnId, ...(trusted ? { ownerOrigin: "desktop-owner" } : {}),
      message: { id, role: "user", content, status: "complete", createdAt: new Date().toISOString() },
    });
  };
  let callNumber = 0;
  const remind = async input => {
    const id = `call-${++callNumber}`;
    calls.set(key(sessionId, id), { toolName: "AssistantReminder", turnId: activeTurns.get(sessionId) });
    try { return await controller.reminder(sessionId, id, input); }
    finally { calls.delete(key(sessionId, id)); }
  };
  const request = "10分钟后提醒我提交报销";
  await owner(request, "explicit");
  const clock = await remind({ action: "clock" });
  assert.ok(clock.ownerRequestReceivedAt, "clock exposes the current trusted receipt anchor");
  const input = { action: "create", ownerRequest: request, text: "提交报销",
    dueAt: new Date(Date.parse(clock.ownerRequestReceivedAt) + 600_000).toISOString() };
  const registered = await remind(input);
  assert.equal(registered.reminder.state, "scheduled");
  assert.equal(registered.reminder.dueAt, Date.parse(input.dueAt));
  assert.equal((await remind(input)).reminder.id, registered.reminder.id, "fresh model call does not duplicate owner request");
  assert.equal((await controller.wakeRequest({ kind: "wake.snapshot" })).state.paused, true);
  assert.equal((await remind({ action: "count" })).count, 1);
  await assert.rejects(remind({ ...input, text: "额外未授权内容" }));
  await owner("把提交报销的提醒改到明天21点", "retime");
  const receipt = await remind({ action: "clock" });
  const due = new Date(receipt.ownerRequestReceivedAt); due.setDate(due.getDate() + 1); due.setHours(21, 0, 0, 0);
  const updated = await remind({ action: "update", ownerRequest: "把提交报销的提醒改到明天21点",
    id: registered.reminder.id, revision: registered.reminder.revision, dueAt: due.toISOString() });
  assert.equal(updated.reminder.dueAt, due.getTime());
  await owner("我先去洗澡，报销回来再说", "plan");
  await assert.rejects(remind(input), /owner|request|explicit|stale/i);
  await assert.rejects(remind({ ...input, ownerRequest: "我先去洗澡，报销回来再说" }), /owner|request|explicit/i);
  await owner(request, "untrusted", false);
  await assert.rejects(remind(input), /owner|request|explicit/i);
  assert.equal((await remind({ action: "count" })).count, 1);
  const cancelled = await remind({ action: "cancel", id: updated.reminder.id, revision: updated.reminder.revision });
  assert.equal(cancelled.reminder.state, "cancelled", "cancel remains available without new scheduling authority");
  console.log("PASS real Host provenance -> active-turn clock -> create/deduplicate/update while wake paused; plan, stale and untrusted inputs rejected; reads/cancel preserved");
} finally {
  if (host && turnId && sessionId) await host.call("session.endTurn", { sessionId, turnId, status: "completed" }).catch(() => {});
  await host?.dispose();
  await rm(root, { recursive: true, force: true });
}
