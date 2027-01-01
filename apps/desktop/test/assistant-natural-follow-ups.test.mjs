import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`export async function resolve(s,c,n){if(s==='@asterdesk/shared/protocol')return n(${JSON.stringify(new URL('../../../packages/shared/src/protocol.ts', import.meta.url).href)},c);return n(s,c)}`));
const { createAssistantNaturalFollowUps } = await import("../electron/main/services/assistant-natural-follow-ups.ts");
const { registerAssistantNaturalFollowUpIpc } = await import("../electron/main/ipc/assistant-natural-follow-up-ipc.ts");
const { IPC, IPC_WHITELIST } = await import("../../../packages/shared/src/protocol.ts");
function fixture() {
  let now = new Date(2026, 11, 31, 12).getTime(), owner = "primary", running = true, busy = false, connected = true;
  let snapshot = { sessionId: owner, enabled: false, revision: 0, nextCheckAt: null, items: [] };
  const calls = [], events = [], errors = [];
  let block = false, status = "idle", onCall = async () => {}, rows = [], identity = true, projectPath;
  let host = { async call(method, params) {
    calls.push([method, params]); await onCall(method, params);
    if (method === "session.assistant.is") return { isAssistant: identity };
    if (method === "session.get") return { session: { id: owner, projectPath } };
    if (method === "session.collaboration.status") return { status };
    if (method === "assistant.reminderCheckIns") return { entries: [] };
    assert.equal(params.sessionId, owner);
    if (method === "session.naturalFollowUpSnapshot") return structuredClone(snapshot);
    if (method === "session.setNaturalFollowUpEnabled") {
      if (params.expectedRevision !== snapshot.revision) throw Error("STALE_REVISION");
      snapshot.enabled = params.enabled; snapshot.revision++; return structuredClone(snapshot);
    }
    if (method === "session.actNaturalFollowUp") {
      if (params.expectedRevision !== snapshot.items[0].revision) throw Error("STALE_REVISION");
      snapshot.items[0].status = params.operation === "complete" ? "completed" : "cancelled";
      snapshot.items[0].revision++; return structuredClone(snapshot);
    }
    assert.equal(method, "session.tickNaturalFollowUps");
    const item = snapshot.items.find(row => row.status === "waiting");
    const messages = item ? [{ id: "assistant-natural-follow-up:" + item.id, role: "assistant", status: "complete", createdAt: new Date(now).toISOString(), content: params.questionText }] : [];
    if (item) item.status = "asked";
    return { ...structuredClone(snapshot), messages };
  }};
  const ports = {
    sessionId: () => owner, host: () => connected ? host : null, running: () => running,
    now: () => now, getLocale: () => "en", isBusy: () => busy,
    reminders: async () => block ? [{ state: "scheduled", dueAt: now, sourceSessionId: owner }] : rows,
    delivered: (sessionId, message) => events.push({ sessionId, message }), log: error => errors.push(String(error)),
  };
  let service = createAssistantNaturalFollowUps(ports);
  const candidate = () => { snapshot.items = [{ id: "one", sourceSeq: 3, quote: "I will do it", summary: "do it", status: "waiting", revision: 0, createdAt: now - 1800000, dueAt: now - 1 }]; };
  return { get service() { return service; }, calls, events, errors, candidate,
    enabled: () => { snapshot.enabled = true; }, time: value => { now = value; }, advance: ms => { now += ms; },
    owner: value => { owner = value; }, stop: () => { running = false; service.invalidate(); },
    busy: value => { busy = value; }, status: value => { status = value; }, block: value => { block = value; },
    rows: value => { rows = value; }, identity: value => { identity = value; }, project: value => { projectPath = value; },
    connect: value => { connected = value; }, replaceHost: () => { host = { ...host }; },
    intercept: fn => { onCall = fn; }, restart: () => { service.invalidate(); service = createAssistantNaturalFollowUps(ports); },
  };
}
test("native main-frame IPC only, with no internal/plugin handler", async () => {
  const handlers = new Map(); let calls = 0;
  registerAssistantNaturalFollowUpIpc({
    handle: assert.fail, handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: event => { if (event.sender.id !== 7) throw Error("PERMISSION_DENIED"); },
  }, { naturalFollowUp: async input => { calls++; return input; } });
  assert.ok(IPC_WHITELIST.has(IPC.invoke.assistantNaturalFollowUp));
  const handler = handlers.get(IPC.invoke.assistantNaturalFollowUp), frame = {};
  const event = { sender: { id: 7, mainFrame: frame }, senderFrame: frame };
  assert.deepEqual(await handler(event, { action: "snapshot" }), { action: "snapshot" });
  await assert.rejects(handler({ ...event, sender: { id: 8, mainFrame: frame } }, {}), /PERMISSION_DENIED/);
  await assert.rejects(handler({ ...event, senderFrame: {} }, {}), /PERMISSION_DENIED/);
  assert.equal(calls, 1);
});
test("default-off native user path enables, reads, completes and cancels with CAS", async () => {
  const f = fixture();
  assert.equal((await f.service.request({ action: "snapshot" })).enabled, false);
  await f.service.tick(); assert.equal(f.calls.some(([m]) => m === "session.tickNaturalFollowUps"), false);
  assert.equal((await f.service.request({ action: "setEnabled", enabled: true, expectedRevision: 0 })).enabled, true);
  await assert.rejects(f.service.request({ action: "setEnabled", enabled: false, expectedRevision: 0 }), /STALE_REVISION/);
  f.candidate();
  assert.equal((await f.service.request({ action: "snapshot" })).items.length, 1);
  assert.equal((await f.service.request({ action: "complete", id: "one", expectedRevision: 0 })).items[0].status, "completed");
  assert.equal((await f.service.request({ action: "cancel", id: "one", expectedRevision: 1 })).items[0].status, "cancelled");
  for (const input of [{ action: "snapshot", sessionId: "other" }, { action: "setEnabled", enabled: 1, expectedRevision: 0 }, { action: "cancel", id: "one", expectedRevision: -1 }, { action: "tick" }, null])
    await assert.rejects(f.service.request(input), /Invalid/);
});
test("only current projectless assistant can read or opt in", async () => {
  for (const change of [f => f.owner(undefined), f => f.identity(false), f => f.project("C:/project")]) {
    const f = fixture(); change(f);
    await assert.rejects(f.service.request({ action: "setEnabled", enabled: true, expectedRevision: 0 }));
    assert.equal(f.calls.some(([m]) => m === "session.setNaturalFollowUpEnabled"), false);
  }
});
test("one Host-returned static chat question, never provider, append or notification calls", async () => {
  const f = fixture(); f.enabled(); f.candidate();
  await Promise.all([f.service.tick(), f.service.tick()]);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].sessionId, "primary");
  assert.equal(f.events[0].message.content, "How is that going?");
  assert.equal(f.calls.filter(([m]) => m === "session.tickNaturalFollowUps").length, 1);
  assert.equal(f.calls.some(([m]) => /provider|notification|appendMessage|agent[.]prompt/i.test(m)), false);
});
test("active, queued, nighttime and nearby reminder slots pause natural ticks", async () => {
  for (const change of [f => f.busy(true), f => f.status("queued"), f => f.status("running"), f => f.block(true),
    f => f.time(new Date(2026,11,31,23).getTime())]) {
    const f = fixture(); f.enabled(); f.candidate(); change(f); await f.service.tick();
    assert.equal(f.events.length, 0); assert.equal(f.calls.some(([m]) => m === "session.tickNaturalFollowUps"), false);
  }
});
test("expired previous-day item does not freeze Host retirement or later intentions", async () => {
  const f = fixture(); f.enabled(); f.candidate();
  f.time(new Date(2027,0,1,12).getTime());
  await f.service.tick();
  assert.equal(f.calls.some(([method]) => method === "session.tickNaturalFollowUps"), true);
});
test("stale Host, owner, stop, restart or active turn discards an awaited result", async () => {
  for (const change of [f => f.replaceHost(), f => f.owner("other"), f => f.stop(), f => f.restart(), f => f.busy(true)]) {
    const f = fixture(); f.enabled(); f.candidate();
    f.intercept(async method => { if (method === "session.tickNaturalFollowUps") change(f); });
    await f.service.tick(); assert.equal(f.events.length, 0);
  }
});
test("disconnect retries are bounded, reconnect and process restart re-read Host state", async () => {
  const f = fixture(); f.enabled(); f.candidate(); f.connect(false);
  await f.service.tick(); await f.service.tick(); assert.equal(f.errors.length, 1);
  f.connect(true); await f.service.tick(); assert.equal(f.events.length, 1);
  f.restart(); await f.service.tick(); assert.equal(f.events.length, 1);
  f.intercept(async method => { if (method === "session.naturalFollowUpSnapshot") throw Error("host read failed"); });
  f.advance(60000); await f.service.tick(); assert.match(f.errors.at(-1), /host read failed/);
  await assert.rejects(f.service.request({ action: "snapshot" }), /host read failed/);
});
test("controller user path and lifecycle use the new service on the serialized lane", async t => {
  const { createAssistantController } = await import("../electron/main/services/assistant-controller.ts");
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "natural-controller-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, "assistant"));
  await writeFile(join(dataDir, "assistant/controller.json"), JSON.stringify({ version: 2, primarySessionId: "primary", sessions: [{ sessionId: "primary" }], registrations: [], reports: [] }));
  const f = fixture();
  // The public service fixture's Host is the external boundary; controller internals remain real.
  const host = { async call(method, params) {
    if (method === "session.assistant.is") return { isAssistant: true };
    if (method === "session.get") return { session: { id: "primary" } };
    if (method === "session.naturalFollowUpSnapshot") return { sessionId: "primary", enabled: false, revision: 0, nextCheckAt: null, items: [] };
    throw Error("Unexpected Host call: " + method);
  }};
  const controller = createAssistantController({ dataDir, host: () => host, available: () => false, collaboration: {}, changed() {}, log: assert.fail });
  assert.equal((await controller.naturalFollowUp({ action: "snapshot" })).sessionId, "primary");
  await assert.rejects(controller.naturalFollowUp({ action: "snapshot", sessionId: "spoof" }));
  await controller.stop();
  await assert.rejects(controller.naturalFollowUp({ action: "snapshot" }), /unavailable|stopped/i);
});
test("public API and passive broadcaster are wired without exposing remote/model commands", async () => {
  const api = await readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8");
  const main = await readFile(new URL("../electron/main/index.ts", import.meta.url), "utf8");
  assert.match(api, /assistantNaturalFollowUp:/);
  assert.match(main, /naturalFollowUpDelivered:[\s\S]*?assistantReminderDelivered[\s\S]*?recovered: true/);
});
