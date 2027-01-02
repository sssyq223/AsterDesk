import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionArchiveActions, selectAutoArchiveSessionIds } = await import("../src/stores/slices/session-archive.ts");
const { resolveSessionAutoArchiveDays } = await import("../src/lib/session-auto-archive.ts");
const now = Date.parse("2027-01-02T12:00:00Z");
const day = 86_400_000;
const ago = days => new Date(now - days * day).toISOString();

function fixture(context, days = 7) {
  context.mock.timers.enable({ apis: ["Date"], now });
  let state = { ready: true, healthOk: true, settings: { sessionAutoArchiveDays: days }, sessions: [],
    sessionMeta: {}, runningSessions: {}, agentStatuses: {}, pendingPermissions: {}, pendingAsks: {},
    queuedPrompts: {}, pendingPlans: {} };
  const writes = [];
  const get = () => state;
  const set = update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; };
  const persist = get => writes.push(structuredClone(get().sessionMeta));
  const actions = createSessionArchiveActions({ get, set }, persist);
  const add = (id, patch = {}) => state.sessions.push({ id, messageCount: 1, updatedAt: ago(8), ...patch });
  return { get, set, actions, add, writes };
}

test("deadline resolution rejects coercion, invalid values and implicit defaults", () => {
  for (const value of [undefined, null, 0, 1, "7", 7.5, true, {}, NaN, Infinity]) assert.equal(resolveSessionAutoArchiveDays(value), undefined);
  for (const value of [7, 14, 30]) assert.equal(resolveSessionAutoArchiveDays(value), value);
});

test("selection excludes every live, pending, protected, empty or malformed row", context => {
  const { get, set, add } = fixture(context);
  for (const id of ["eligible", "pinned", "archived", "active", "opening", "fresh-running", "local-running", "status-running", "permission", "ask", "queued", "plan", "exempt"]) add(id);
  for (const [id, patch] of [["empty", { messageCount: 0 }], ["unknown", { messageCount: undefined }],
    ["fraction", { messageCount: 1.5 }], ["negative", { messageCount: -1 }], ["scheduled", { scheduledRun: true }],
    ["bad", { updatedAt: "invalid" }], ["numeric", { updatedAt: 0 }], ["short", { updatedAt: "7" }],
    ["future", { updatedAt: ago(-1) }], ["cutoff", { updatedAt: ago(7) }]]) add(id, patch);
  set({ sessionMeta: { pinned: { pinned: true }, archived: { archived: true }, exempt: { autoArchiveExemptThrough: now - 8 * day } },
    activeSessionId: "active", selectingSessionId: "opening", runningSessions: { "local-running": true },
    agentStatuses: { "status-running": { isRunning: true } }, pendingPermissions: { permission: [{}] },
    pendingAsks: { ask: [{}] }, queuedPrompts: { queued: [{}] }, pendingPlans: { plan: {} } });
  assert.deepEqual([...selectAutoArchiveSessionIds(get(), now, 7, ["fresh-running"])], ["eligible"]);
});

test("scan batches persistence, throttles ten minutes and scans changed deadlines immediately", context => {
  const { get, set, add, actions, writes } = fixture(context, null);
  add("old");
  actions.scanSessionAutoArchive();
  assert.equal(writes.length, 0);
  set({ settings: { sessionAutoArchiveDays: 30 } });
  actions.scanSessionAutoArchive();
  assert.equal(writes.length, 0);
  set({ settings: { sessionAutoArchiveDays: 7 } });
  actions.scanSessionAutoArchive();
  assert.deepEqual(get().sessionMeta.old, { archived: true, autoArchived: true });
  add("later"); add("later2");
  context.mock.timers.tick(599_999);
  actions.scanSessionAutoArchive();
  assert.equal(writes.length, 1);
  context.mock.timers.tick(1);
  actions.scanSessionAutoArchive();
  assert.equal(writes.length, 2);
  assert.equal(writes.at(-1).later2.archived, true);
  set({ settings: { sessionAutoArchiveDays: null } });
  actions.scanSessionAutoArchive();
  add("off");
  actions.scanSessionAutoArchive({ force: true });
  assert.equal(get().sessionMeta.off, undefined);
  set({ settings: { sessionAutoArchiveDays: 7 } });
  actions.scanSessionAutoArchive();
  assert.equal(get().sessionMeta.off.archived, true);
});

test("auto restore exemption survives recreation, preserves metadata and requires newer aged activity", context => {
  const { get, set, add, actions } = fixture(context);
  add("old");
  set({ sessionMeta: { old: { order: 2, manualTitle: true } } });
  actions.scanSessionAutoArchive();
  actions.restoreSession("old");
  actions.restoreSession("old");
  assert.deepEqual(get().sessionMeta.old, { archived: false, order: 2, manualTitle: true, autoArchiveExemptThrough: now - 8 * day });
  const reloaded = createSessionArchiveActions({ get, set }, () => {});
  reloaded.scanSessionAutoArchive();
  assert.equal(get().sessionMeta.old.archived, false);
  get().sessions[0].title = "Renamed";
  reloaded.scanSessionAutoArchive({ force: true });
  assert.equal(get().sessionMeta.old.archived, false);
  get().sessions[0].updatedAt = ago(1);
  reloaded.scanSessionAutoArchive({ force: true });
  assert.equal(get().sessionMeta.old.archived, false);
  context.mock.timers.tick(7 * day);
  reloaded.scanSessionAutoArchive();
  assert.equal(get().sessionMeta.old.archived, true);
  reloaded.toggleSessionArchived("old");
  reloaded.archiveSession("old");
  reloaded.restoreSession("old");
  assert.equal(get().sessionMeta.old.autoArchiveExemptThrough, undefined);
  reloaded.scanSessionAutoArchive({ force: true });
  assert.equal(get().sessionMeta.old.archived, true);
});

test("unready or unhealthy stores never archive, even forced; a fresh running snapshot wins", context => {
  const { get, set, add, actions, writes } = fixture(context);
  add("old");
  set({ ready: false });
  actions.scanSessionAutoArchive({ force: true });
  set({ ready: true, healthOk: false });
  actions.scanSessionAutoArchive({ force: true });
  assert.equal(writes.length, 0);
  set({ healthOk: true });
  actions.scanSessionAutoArchive({ runningSessionIds: ["old"] });
  assert.equal(get().sessionMeta.old, undefined);
  actions.scanSessionAutoArchive({ force: true });
  assert.equal(get().sessionMeta.old.archived, true);
});
