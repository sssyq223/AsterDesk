// Real isolated Host boundary; no Desktop, provider, model, notification or owner profile.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { register } from "node:module";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
import { PROTOCOL_VERSION } from "../packages/shared/dist/index.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";

const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(
  process.env.CARGO_TARGET_DIR ?? "target", "debug",
  "asterdesk-host-core" + (process.platform === "win32" ? ".exe" : ""),
));
const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "assistant-wake-"));
const dataDir = join(root, "data");
const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ASTERDESK_DATA_DIR: dataDir, PI_SCRATCH_DIR: root };
let host;
async function open(clientName = "pi-host") {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName });
}
const context = sessionId => host.call("session.wakeContext", { sessionId });
const publish = (sessionId, receipt, id) => host.call("session.appendWakeMessage", {
  sessionId, expectedOwnerSeq: receipt.latestOwnerSeq, expectedReceiptSeq: receipt.ownerSeq,
  expectedHistoryRevision: receipt.historyRevision,
  message: { id, role: "assistant", content: "How is your desk now?", status: "complete", createdAt: new Date().toISOString() },
});
async function owner(sessionId, id, content) {
  const { turnId } = await host.call("session.beginTurn", { sessionId });
  await host.call("session.appendOwnerUserMessage", { sessionId, turnId, ownerOrigin: "desktop-owner",
    message: { id, role: "user", content, status: "complete", createdAt: new Date().toISOString() } });
  await host.call("session.endTurn", { sessionId, turnId, status: "completed" });
}
try {
  await open();
  const sessionId = (await host.call("session.create", { title: "Idle chat boundary", mode: "agent" })).session.id;
  await host.call("session.assistant.register", { sessionId });
  await owner(sessionId, "start", "I will tidy my desk");
  const before = await context(sessionId);
  assert.ok(before.ownerSeq > 0);
  assert.match(before.historyRevision, /^[0-9a-f]{64}$/);
  assert.equal((await context(sessionId)).historyRevision, before.historyRevision);
  assert.equal((await publish(sessionId, before, "assistant-wake:first")).delivered, true);
  assert.equal((await publish(sessionId, before, "assistant-wake:first")).delivered, false);
  assert.equal((await host.call("session.listOwnerInputs", { sessionId })).inputs.length, 1);
  await owner(sessionId, "done", "My desk is already tidy");
  assert.equal((await publish(sessionId, before, "assistant-wake:obsolete")).delivered, false);
  const latest = await context(sessionId);
  assert.ok(latest.messages.some(message => message.content === "My desk is already tidy"));
  const { turnId } = await host.call("session.beginTurn", { sessionId });
  assert.equal((await publish(sessionId, latest, "assistant-wake:busy")).delivered, false);
  await host.call("session.endTurn", { sessionId, turnId, status: "completed" });
  await host.dispose();
  await open();
  assert.equal((await publish(sessionId, latest, "assistant-wake:first")).delivered, false);
  assert.equal((await context(sessionId)).messages.filter(message => message.id === "assistant-wake:first").length, 1);
  // Deleted/replaced trusted history cannot validate an older generated draft.
  await host.call("session.deleteMessage", { sessionId, messageId: "done" });
  assert.equal((await publish(sessionId, latest, "assistant-wake:edited")).delivered, false);
  // Exercise transcript-only corrections with an intact nonzero owner receipt.
  // SQL history edits retire receipts too, masking a missing revision fence.
  for (const role of ["assistant", "system"]) {
    for (const edit of [true, false]) {
      const historySession = (await host.call("session.create", { title: "History fence", mode: "agent" })).session.id;
      await host.call("session.assistant.register", { sessionId: historySession });
      await owner(historySession, `owner-${role}-${edit}`, "Keep this receipt unchanged");
      const historyId = `history-${role}-${edit}`;
      await host.call("session.appendMessage", { sessionId: historySession, message: {
        id: historyId, role, content: "Earlier context", status: "complete", createdAt: "2027-01-01T00:00:00Z",
      } });
      const oldHistory = await context(historySession);
      assert.ok(oldHistory.ownerSeq > 0);
      await host.dispose();
      const path = join(dataDir, "sessions", `${historySession}.jsonl`);
      const original = await readFile(path, "utf8");
      const changed = original.match(/[^\n]*\n|[^\n]+$/g).map(line => {
        if (JSON.parse(line).id !== historyId) return line;
        return edit ? line.replace("Earlier context", "Updated context") : "";
      }).join("");
      if (edit) assert.equal(changed.length, original.length);
      else assert.ok(original.startsWith(changed));
      await writeFile(path, changed);
      await open();
      const newHistory = await context(historySession);
      assert.equal(newHistory.ownerSeq, oldHistory.ownerSeq);
      assert.equal(newHistory.latestOwnerSeq, oldHistory.latestOwnerSeq);
      assert.notEqual(newHistory.historyRevision, oldHistory.historyRevision);
      assert.equal(newHistory.messages.some(message => message.content === "Updated context"), edit);
      assert.equal(newHistory.messages.some(message => message.content === "Earlier context"), false);
      assert.equal((await publish(historySession, oldHistory, `assistant-wake:stale-${role}-${edit}`)).delivered, false);
      assert.equal((await publish(historySession, newHistory, `assistant-wake:fresh-${role}-${edit}`)).delivered, true);
    }
  }
  const legacy = await host.call("session.naturalFollowUpSnapshot", { sessionId });
  assert.equal(legacy.authorization?.enabled ?? legacy.enabled ?? false, false);
  await assert.rejects(host.call("session.setNaturalFollowUpEnabled", { sessionId, enabled: true, expectedRevision: 0 }));
  // Full program-owned idle path against the real Host with a deterministic,
  // offline model edge. No appointment tool is involved and no notification port exists.
  const { createAssistantController } = await import("../apps/desktop/electron/main/services/assistant-controller.ts");
  const idleId = (await host.call("session.create", { title: "Idle controller", mode: "agent" })).session.id;
  await host.call("session.assistant.register", { sessionId: idleId });
  await owner(idleId, "idle-owner", "The desk is completely tidy; nothing remains.");
  await mkdir(join(dataDir, "assistant"), { recursive: true });
  await writeFile(join(dataDir, "assistant/controller.json"), JSON.stringify({ version: 2, primarySessionId: idleId, sessions: [{ sessionId: idleId }], registrations: [], reports: [] }));
  const tomorrow = new Date(Date.now() + 36 * 3600_000); tomorrow.setHours(12, 0, 0, 0);
  let clock = tomorrow.getTime(), requests = 0, reply = null;
  const delivered = [];
  const controller = createAssistantController({ dataDir, host: () => host, now: () => clock, available: () => true,
    isSessionBusy: () => false, changed() {}, log: error => { throw error; },
    generateWake: async input => { requests++; assert(input.messages.some(m => m.content.includes("completely tidy"))); return { text: reply }; },
    wakeDelivered: (_session, message) => delivered.push(message),
    collaboration: { async drain() {}, async settle() {}, async createDesktopTaskGrant() { throw Error("Unexpected worker grant"); }, async dispatchTaskGrant() { throw Error("Unexpected worker dispatch"); }, async cancelDesktopTask() {} },
  });
  const native = async input => controller.wakeRequest({ expectedRevision: (await controller.wakeRequest({ kind: "wake.snapshot" })).state.revision, ...input });
  try {
    await native({ kind: "wake.configure", enabled: true, policy: "idle-v1" });
    clock += 45 * 60_000; await controller.tick();
    assert.equal(requests, 1); assert.equal(delivered.length, 0);
    assert.equal((await controller.wakeRequest({ kind: "wake.snapshot" })).state.lastOutcome, "silent");
    await native({ kind: "wake.configure", paused: true });
    clock += 120 * 60_000; await controller.tick(); assert.equal(requests, 1);
    await native({ kind: "wake.configure", paused: false });
    reply = "A useful current check-in.";
    await native({ kind: "wake.runNow", confirmed: true });
    const view = await controller.wakeRequest({ kind: "wake.snapshot" });
    assert.equal(view.pending, null); assert.equal(view.state.waiting, true); assert.equal(delivered.length, 1);
    assert.equal((await context(idleId)).messages.filter(m => m.id === delivered[0].id).length, 1);
    await assert.rejects(native({ kind: "wake.runNow", confirmed: true }), /waiting/);
    await assert.rejects(controller.proposeTask(idleId, "old-model-call", { mode: "wake", title: "Old", prompt: "Retired" }), /retired/);
    assert.equal(requests, 2);
  } finally { await controller.stop(); }
  await host.dispose();
  await open("plugin-host");
  await assert.rejects(context(sessionId), /private assistant wake API/);
  await assert.rejects(publish(sessionId, latest, "assistant-wake:plugin"), /private assistant wake API/);
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "pi-host" });
  await assert.rejects(context(sessionId), /private assistant wake API/);
  console.log("PASS idle chat: real Host receipt, no-appointment program trigger, completion silence, pause/resume, confirmed manual check, waiting, retired model calls, owner/history/idle/dedup/restart/private-transport fences");
} finally {
  await host?.dispose();
  await rm(root, { recursive: true, force: true });
}
