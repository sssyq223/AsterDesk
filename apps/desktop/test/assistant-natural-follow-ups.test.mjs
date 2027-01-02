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
  const now = new Date(2026, 11, 31, 12).getTime();
  let owner = "primary", running = true, connected = true, identity = true, projectPath, archivedAt;
  const snapshot = { sessionId: owner, enabled: false, revision: 0, nextCheckAt: null, items: [] };
  const calls = [];
  let onCall = async () => {};
  let host = { async call(method, params) {
    calls.push([method, params]); await onCall(method, params);
    if (method === "session.assistant.is") return { isAssistant: identity };
    if (method === "session.get") return { session: { id: snapshot.sessionId, projectPath, archivedAt } };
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
  const ports = { sessionId: () => owner, host: () => connected ? host : null, running: () => running };
  let service = createAssistantNaturalFollowUps(ports);
  const candidate = () => { snapshot.items = [{ id: "one", sourceSeq: 3, quote: "I will do it", summary: "do it", status: "waiting", revision: 0, createdAt: now - 1800000, dueAt: now - 1 }]; };
  return { get service() { return service; }, calls, candidate,
    patch: value => { Object.assign(snapshot, value); },
    enabled: () => { snapshot.enabled = true; },
    owner: value => { owner = value; }, stop: () => { running = false; service.invalidate(); },
    identity: value => { identity = value; }, project: value => { projectPath = value; }, archive: () => { archivedAt = new Date(now).toISOString(); },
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
});
test("only the current unarchived projectless assistant can read or disable legacy state", async () => {
  for (const change of [f => f.owner(undefined), f => f.identity(false), f => f.project("C:/project"), f => f.archive()]) {
    for (const input of [{ action: "snapshot" }, { action: "setEnabled", enabled: false, expectedRevision: 0 }]) {
      const f = fixture(); change(f);
      await assert.rejects(f.service.request(input), /unavailable|current.*assistant/);
      assert.equal(f.calls.some(([method]) => method === "session.naturalFollowUpSnapshot" || method === "session.setNaturalFollowUpEnabled"), false);
    }
  }
});
test("legacy reads and disable reject invalidated results at every async boundary", async () => {
  for (const method of ["session.assistant.is", "session.get", "session.naturalFollowUpSnapshot", "session.setNaturalFollowUpEnabled"]) {
    for (const change of [f => f.replaceHost(), f => f.owner("other"), f => f.stop(), f => f.restart(), f => f.connect(false)]) {
      for (const input of [{ action: "snapshot" }, { action: "setEnabled", enabled: false, expectedRevision: 0 }]) {
        if (method === "session.naturalFollowUpSnapshot" && input.action !== "snapshot" || method === "session.setNaturalFollowUpEnabled" && input.action === "snapshot") continue;
        const f = fixture();
        f.intercept(async called => { if (called === method) change(f); });
        await assert.rejects(f.service.request(input), /Stale natural follow-up lifecycle/);
        assert.equal(f.calls.at(-1)[0], method, "stale reads must not reach the next Host boundary");
      }
    }
  }
});
test("explicit compatibility reads surface Host errors and recover only on another explicit request", async () => {
  const f = fixture();
  f.intercept(async method => { if (method === "session.naturalFollowUpSnapshot") throw Error("host read failed"); });
  await assert.rejects(f.service.request({ action: "snapshot" }), /host read failed/);
  f.intercept(async () => {});
  assert.equal((await f.service.request({ action: "snapshot" })).enabled, false);
});
test("native IPC through the real controller retains disable CAS across polling, restart and stop without retired processing", async t => {
  const { createAssistantController } = await import("../electron/main/services/assistant-controller.ts");
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "natural-controller-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, "assistant"));
  await writeFile(join(dataDir, "assistant/controller.json"), JSON.stringify({ version: 2, primarySessionId: "primary", sessions: [{ sessionId: "primary" }], registrations: [], reports: [] }));
  const snapshot = { sessionId: "primary", enabled: true, revision: 3, nextCheckAt: null, items: [] };
  const calls = [];
  // Mock only the Host boundary; IPC, controller, compatibility adapter and timer lane remain real.
  const host = { async call(method, params) {
    calls.push(method);
    if (method === "session.assistant.is") return { isAssistant: true };
    if (method === "session.get") return { session: { id: "primary" } };
    if (method === "session.setNaturalFollowUpEnabled") {
      assert.equal(params.enabled, false);
      if (params.expectedRevision !== snapshot.revision) throw Error("STALE_REVISION");
      snapshot.enabled = false; snapshot.revision++;
    } else if (method !== "session.naturalFollowUpSnapshot") throw Error("Unexpected Host call: " + method);
    return structuredClone(snapshot);
  }};
  let now = new Date(2027, 0, 1, 12).getTime();
  const deps = { dataDir, host: () => host, now: () => now, available: () => true, collaboration: {}, changed() {}, reminderDelivered: assert.fail, log: assert.fail };
  let controller = createAssistantController(deps);
  t.after(() => controller.stop());
  const handlers = new Map();
  registerAssistantNaturalFollowUpIpc({ handle: assert.fail, handleWithEvent: (channel, handler) => handlers.set(channel, handler), assertMainWindowSender() {} }, {
    naturalFollowUp: input => controller.naturalFollowUp(input),
  });
  const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame };
  const request = input => handlers.get(IPC.invoke.assistantNaturalFollowUp)(event, input);
  assert.equal((await request({ action: "snapshot" })).revision, 3);
  calls.length = 0;
  await Promise.all([controller.tick(), controller.tick()]);
  assert.deepEqual(calls, [], "even enabled legacy consent must not restart retired polling");
  await assert.rejects(request({ action: "snapshot", sessionId: "spoof" }), /Invalid/);
  await assert.rejects(request({ action: "setEnabled", enabled: false, expectedRevision: 2 }), /STALE_REVISION/);
  assert.equal((await request({ action: "setEnabled", enabled: false, expectedRevision: 3 })).enabled, false);
  for (const input of [
    { action: "setEnabled", enabled: true, expectedRevision: 4 },
    { action: "complete", id: "one", expectedRevision: 0 },
    { action: "cancel", id: "one", expectedRevision: 0 },
  ]) await assert.rejects(request(input), /retired/);
  for (let day = 0; day < 2; day++) {
    calls.length = 0;
    await Promise.all([controller.tick(), controller.tick()]);
    assert.deepEqual(calls, [], "normal controller polling must not call the retired Host processing API");
    now += 86400000;
    await controller.stop();
    controller = createAssistantController(deps);
    assert.deepEqual(await request({ action: "snapshot" }), { ...snapshot, enabled: false, revision: 4 });
  }
  await controller.stop();
  await assert.rejects(request({ action: "snapshot" }), /unavailable|stopped/i);
});
test("public compatibility API remains without retired delivery wiring", async () => {
  const api = await readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8");
  const main = await readFile(new URL("../electron/main/index.ts", import.meta.url), "utf8");
  assert.match(api, /assistantNaturalFollowUp:/);
  assert.doesNotMatch(main, /naturalFollowUpDelivered/);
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
  f.restart();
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
