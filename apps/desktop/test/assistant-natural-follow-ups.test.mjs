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
  const snapshot = { sessionId: owner, enabled: false, revision: 0, nextCheckAt: null, items: [] };
  const calls = [], events = [], errors = [], probes = [];
  let block = false, status = "idle", onCall = async () => {}, identity = true, projectPath;
  let host = { async call(method, params) {
    calls.push([method, params]); await onCall(method, params);
    if (method === "session.assistant.is") return { isAssistant: identity };
    if (method === "session.get") return { session: { id: snapshot.sessionId, projectPath } };
    if (method === "session.collaboration.status") return { status };
    assert.equal(params.sessionId, snapshot.sessionId);
    if (method === "session.naturalFollowUpSnapshot") return structuredClone(snapshot);
    if (method === "session.setNaturalFollowUpEnabled") {
      assert.equal(params.enabled, false);
      if (params.expectedRevision !== snapshot.revision) throw Error("STALE_REVISION");
      if (snapshot.enabled) { snapshot.enabled = false; snapshot.revision++; }
      return structuredClone(snapshot);
    }
    assert.fail("Unexpected Host call: " + method);
  }};
  const ports = {
    sessionId: () => owner, host: () => connected ? host : null, running: () => running,
    now: () => { probes.push("now"); return now; },
    getLocale: () => { probes.push("locale"); return "en"; },
    isBusy: () => { probes.push("busy"); return busy; },
    reminders: async () => { probes.push("reminders"); return block ? [{ state: "scheduled", dueAt: now, sourceSessionId: owner }] : []; },
    delivered: (sessionId, message) => events.push({ sessionId, message }), log: error => errors.push(String(error)),
  };
  let service = createAssistantNaturalFollowUps(ports);
  const candidate = () => { snapshot.items = [{ id: "one", sourceSeq: 3, quote: "I will do it", summary: "do it", status: "waiting", revision: 0, createdAt: now - 1800000, dueAt: now - 1 }]; };
  return { get service() { return service; }, calls, events, errors, probes, candidate,
    patch: value => { Object.assign(snapshot, value); },
    enabled: () => { snapshot.enabled = true; }, time: value => { now = value; }, advance: ms => { now += ms; },
    owner: value => { owner = value; }, stop: () => { running = false; service.invalidate(); },
    busy: value => { busy = value; }, status: value => { status = value; }, block: value => { block = value; },
    identity: value => { identity = value; }, project: value => { projectPath = value; },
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
test("retired native user path retains the default-off snapshot and rejects enable and item mutations", async () => {
  const f = fixture();
  assert.deepEqual(await f.service.request({ action: "snapshot" }), {
    sessionId: "primary", enabled: false, revision: 0, nextCheckAt: null, items: [],
  });
  f.candidate();
  f.calls.length = 0;
  for (const input of [
    { action: "setEnabled", enabled: true, expectedRevision: 0 },
    { action: "complete", id: "one", expectedRevision: 0 },
    { action: "cancel", id: "one", expectedRevision: 0 },
  ]) await assert.rejects(f.service.request(input), /retired/);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.service.request({ action: "snapshot" })).items[0].status, "waiting");
  for (const input of [{ action: "snapshot", sessionId: "other" }, { action: "setEnabled", enabled: 1, expectedRevision: 0 }, { action: "cancel", id: "one", expectedRevision: -1 }, { action: "tick" }, null])
    await assert.rejects(f.service.request(input), /Invalid/);
});
test("legacy disable preserves Host compare-and-swap and returns the authoritative snapshot", async () => {
  const f = fixture(); f.patch({ enabled: true, revision: 4 });
  await assert.rejects(f.service.request({ action: "setEnabled", enabled: false, expectedRevision: 3 }), /STALE_REVISION/);
  assert.equal((await f.service.request({ action: "snapshot" })).enabled, true);
  const disabled = await f.service.request({ action: "setEnabled", enabled: false, expectedRevision: 4 });
  assert.deepEqual(disabled, { sessionId: "primary", enabled: false, revision: 5, nextCheckAt: null, items: [] });
  await assert.rejects(f.service.request({ action: "setEnabled", enabled: false, expectedRevision: 4 }), /STALE_REVISION/);
  assert.deepEqual(await f.service.request({ action: "setEnabled", enabled: false, expectedRevision: 5 }), disabled);
  assert.deepEqual(f.calls.filter(([method]) => method === "session.setNaturalFollowUpEnabled").map(([, params]) => params),
    [3, 4, 4, 5].map(expectedRevision => ({ sessionId: "primary", enabled: false, expectedRevision })));
  assert.deepEqual(f.events, []);
});
test("only the current projectless assistant can read or disable legacy state", async () => {
  for (const change of [f => f.owner(undefined), f => f.identity(false), f => f.project("C:/project")]) {
    for (const input of [{ action: "snapshot" }, { action: "setEnabled", enabled: false, expectedRevision: 0 }]) {
      const f = fixture(); change(f);
      await assert.rejects(f.service.request(input), /unavailable|current.*assistant/);
      assert.equal(f.calls.some(([method]) => method === "session.naturalFollowUpSnapshot" || method === "session.setNaturalFollowUpEnabled"), false);
    }
  }
});
test("retired ticks neither poll nor deliver even with enabled legacy work and concurrent invocations", async () => {
  const f = fixture(); f.enabled(); f.candidate();
  await Promise.all([f.service.tick(), f.service.tick()]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.errors, []);
});
test("busy, queued, running, reminder, daytime, nighttime and previous-day states cannot restart retired polling", async () => {
  for (const change of [f => f.busy(true), f => f.status("queued"), f => f.status("running"), f => f.block(true),
    f => f.time(new Date(2026, 11, 31, 12).getTime()), f => f.time(new Date(2026, 11, 31, 23).getTime()),
    f => f.time(new Date(2027, 0, 1, 12).getTime())]) {
    const f = fixture(); f.enabled(); f.candidate(); change(f);
    await f.service.tick(); f.advance(86400000); await f.service.tick();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.errors, []);
  }
});
test("legacy snapshot and disable reject results from an invalidated lifecycle", async () => {
  for (const change of [f => f.replaceHost(), f => f.owner("other"), f => f.stop(), f => f.restart(), f => f.connect(false)]) {
    for (const input of [{ action: "snapshot" }, { action: "setEnabled", enabled: false, expectedRevision: 0 }]) {
      const f = fixture();
      f.intercept(async method => {
        if (method === "session.naturalFollowUpSnapshot" || method === "session.setNaturalFollowUpEnabled") change(f);
      });
      await assert.rejects(f.service.request(input), /Stale natural follow-up lifecycle/);
      assert.deepEqual(f.events, []);
    }
  }
});
test("disconnect, reconnect, invalidation and restart never retry or poll retired work", async () => {
  const f = fixture(); f.enabled(); f.candidate(); f.connect(false);
  await f.service.tick(); await f.service.tick();
  f.connect(true); await f.service.tick();
  f.service.reminderDelivered(); f.service.invalidate(); await f.service.tick();
  f.restart(); await f.service.tick();
  f.stop(); await f.service.tick();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.errors, []);
});
test("explicit compatibility reads still surface Host errors without background retries", async () => {
  const f = fixture();
  f.intercept(async method => { if (method === "session.naturalFollowUpSnapshot") throw Error("host read failed"); });
  await assert.rejects(f.service.request({ action: "snapshot" }), /host read failed/);
  f.calls.length = 0;
  f.advance(60000); await f.service.tick();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.errors, []);
});
test("controller user path and lifecycle retain the retired compatibility surface", async t => {
  const { createAssistantController } = await import("../electron/main/services/assistant-controller.ts");
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "natural-controller-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, "assistant"));
  await writeFile(join(dataDir, "assistant/controller.json"), JSON.stringify({ version: 2, primarySessionId: "primary", sessions: [{ sessionId: "primary" }], registrations: [], reports: [] }));
  // Mock only the Host boundary; controller internals remain real.
  const host = { async call(method, params) {
    if (method === "session.assistant.is") return { isAssistant: true };
    if (method === "session.get") return { session: { id: "primary" } };
    if (method === "session.naturalFollowUpSnapshot") return { sessionId: "primary", enabled: false, revision: 0, nextCheckAt: null, items: [] };
    throw Error("Unexpected Host call: " + method);
  }};
  const controller = createAssistantController({ dataDir, host: () => host, available: () => false, collaboration: {}, changed() {}, log: assert.fail });
  assert.equal((await controller.naturalFollowUp({ action: "snapshot" })).sessionId, "primary");
  await assert.rejects(controller.naturalFollowUp({ action: "snapshot", sessionId: "spoof" }));
  for (const input of [
    { action: "setEnabled", enabled: true, expectedRevision: 0 },
    { action: "complete", id: "one", expectedRevision: 0 },
    { action: "cancel", id: "one", expectedRevision: 0 },
  ]) await assert.rejects(controller.naturalFollowUp(input), /retired/);
  await controller.stop();
  await assert.rejects(controller.naturalFollowUp({ action: "snapshot" }), /unavailable|stopped/i);
});
test("public API and passive broadcaster are wired without exposing remote/model commands", async () => {
  const api = await readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8");
  const main = await readFile(new URL("../electron/main/index.ts", import.meta.url), "utf8");
  assert.match(api, /assistantNaturalFollowUp:/);
  assert.match(main, /naturalFollowUpDelivered:[\s\S]*?assistantReminderDelivered[\s\S]*?recovered: true/);
});

test("dated window and durable rate metadata survive the native adapter unchanged", async () => {
  const f = fixture(); f.enabled(); f.candidate();
  const before = await f.service.request({ action: "snapshot" });
  const item = { ...before.items[0], targetDate: "2027-01-01", dueAt: new Date(2027,0,1,18).getTime(), windowEndsAt: new Date(2027,0,1,21).getTime(), timeZone: "Asia/Shanghai" };
  const rateLimit = { dailyLimit: 1, minGapMinutes: 60, deliveredToday: 1, nextAllowedAt: new Date(2027,0,2,0).getTime() };
  f.patch({ items: [item], rateLimit });
  const result = await f.service.request({ action: "snapshot" });
  assert.deepEqual(result.items[0], item);
  assert.deepEqual(result.rateLimit, rateLimit);
  f.calls.length = 0;
  f.time(new Date(2027,0,1,18).getTime());
  await f.service.tick();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.events, []);
  // Compatibility reads preserve metadata, but never treat it as a schedule.
  assert.deepEqual(await f.service.request({ action: "snapshot" }), result);
});
test("malformed additive date, zone and rate metadata fails closed", async () => {
  for (const patch of [
    { rateLimit: { dailyLimit: 0, minGapMinutes: 60, deliveredToday: 0, nextAllowedAt: null } },
    { rateLimit: { dailyLimit: 1, minGapMinutes: 0, deliveredToday: 0, nextAllowedAt: null } },
    { rateLimit: { dailyLimit: 1, minGapMinutes: 60, deliveredToday: -1, nextAllowedAt: null } },
    { rateLimit: { dailyLimit: 1, minGapMinutes: 60, deliveredToday: 0, nextAllowedAt: "tomorrow" } },
    { items: [{ targetDate: "tomorrow", windowEndsAt: 2, dueAt: 1, timeZone: "Asia/Shanghai" }] },
    { items: [{ targetDate: "2027-02-30", windowEndsAt: 2, dueAt: 1, timeZone: "Asia/Shanghai" }] },
    { items: [{ targetDate: "2027-01-01", windowEndsAt: 1, dueAt: 2, timeZone: "Asia/Shanghai" }] },
    { items: [{ targetDate: "2027-01-01", windowEndsAt: 2, dueAt: 1, timeZone: "" }] },
  ]) {
    const f = fixture(); f.patch(patch);
    await assert.rejects(f.service.request({ action: "snapshot" }), /Invalid natural follow-up/);
  }
});
test("date, source and budget cannot be overridden by renderer requests", async () => {
  const f = fixture();
  for (const key of ["targetDate", "windowEndsAt", "timeZone", "rateLimit", "now", "sourceSeq"]) {
    await assert.rejects(f.service.request({ action: "setEnabled", enabled: false, expectedRevision: 0, [key]: 1 }), /Invalid/);
  }
  assert.equal(f.calls.some(([m]) => m === "session.setNaturalFollowUpEnabled"), false);
});
