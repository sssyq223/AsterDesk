import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { IPC, PROTOCOL_VERSION } from "../../../packages/shared/src/protocol.ts";

const now = Date.parse("2027-01-02T12:00:00Z");
const day = 86_400_000;
const ago = days => new Date(now - days * day).toISOString();

async function loadRenderer(context) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: {
      "@asterdesk/shared": fileURLToPath(new URL("../../../packages/shared/src/index.ts", import.meta.url)),
    } },
  });
  context.after(() => server.close());
  const { useAppStore: store } = await server.ssrLoadModule("/src/stores/app-store.ts");
  const settingsApi = await server.ssrLoadModule("/src/lib/api.ts");
  return { store, server, ...settingsApi };
}

async function fixture(context, days) {
  const previous = globalThis.window;
  context.after(() => { globalThis.window = previous; });
  const settings = { defaultMode: "agent", sessionAutoArchiveDays: days };
  const snapshot = { sessions: [], runningSessionIds: ["running"] };
  const add = (id, patch = {}) => snapshot.sessions.push({
    id, title: id, source: "desktop", mode: "agent", permissionMode: "inherit",
    thinkingLevel: "off", messageCount: 1, createdAt: ago(40), updatedAt: ago(8), ...patch,
  });
  let backup = { openProjectPaths: [], sessionMeta: {}, projectMeta: {}, projectSort: "recent",
    sessionView: { sort: "recent", archived: false }, recentProjects: [] };
  const writes = [];
  const i = IPC.invoke;
  const replies = {
    [i.appGetVersion]: { protocolVersion: PROTOCOL_VERSION }, [i.appHealth]: { ok: true },
    [i.providersList]: { providers: [] }, [i.projectGet]: { workspace: null }, [i.appGetOnboarding]: {},
    [i.pluginList]: { plugins: [] }, [i.notificationList]: { notifications: [], unreadCount: 0 },
    [i.plansPending]: { plans: [] }, [i.pluginViews]: [], [i.assistantSnapshot]: { sessions: [] },
  };
  globalThis.window = { piDesktop: { platform: "win32", async invoke(channel, input) {
    let data;
    if (channel === i.settingsGet) data = settings;
    else if (channel === i.sessionList) data = snapshot;
    else if (channel === i.sidebarPreferencesLoad) data = { dataDirectory: "auto-archive-fixture", preferences: backup };
    else if (channel === i.sidebarPreferencesSave) {
      for (const [key, value] of Object.entries(input)) {
        if (key === "sessionMeta" || key === "projectMeta") {
          for (const [id, meta] of Object.entries(value)) {
            if (meta === null) delete backup[key][id];
            else backup[key][id] = structuredClone(meta);
          }
        } else backup[key] = structuredClone(value);
      }
      writes.push(structuredClone(backup));
      data = backup;
    } else {
      assert.ok(Object.hasOwn(replies, channel), `Unexpected IPC: ${channel}`);
      data = replies[channel];
    }
    return { ok: true, data: structuredClone(data) };
  } } };
  const renderer = await loadRenderer(context);
  context.mock.timers.enable({ apis: ["Date"], now });
  return { ...renderer, settings, snapshot, add, writes, meta: backup.sessionMeta, replies };
}

test("settings fail closed and explicit Off survives the renderer merge boundary", async context => {
  const { normalizeSettings, validateSettingsWrite, server } = await fixture(context);
  const { SESSION_AUTO_ARCHIVE_DAYS, resolveSessionAutoArchiveDays } = await server.ssrLoadModule("/src/lib/session-auto-archive.ts");
  assert.deepEqual(SESSION_AUTO_ARCHIVE_DAYS, [7, 14, 30]);
  for (const value of [undefined, null, 0, 1, 7.5, 31, "7", true, {}, NaN, 7, 14, 30]) {
    const expected = [7, 14, 30].includes(value) ? value : undefined;
    assert.equal(resolveSessionAutoArchiveDays(value), expected);
    assert.equal(normalizeSettings({ sessionAutoArchiveDays: value }).sessionAutoArchiveDays, expected);
    if (value != null && expected === undefined) {
      assert.throws(() => validateSettingsWrite({ sessionAutoArchiveDays: value }), { errorCode: "INVALID_PARAMS" });
    }
  }
  const update = JSON.parse(JSON.stringify(validateSettingsWrite({ sessionAutoArchiveDays: null })));
  assert.equal(update.sessionAutoArchiveDays, null);
  const read = normalizeSettings({ theme: "light", sessionAutoArchiveDays: 7, ...update });
  assert.equal(read.sessionAutoArchiveDays, undefined);
  assert.equal(read.theme, "light");
});

test("bootstrap protects live and pending work, empty rows and the exact cutoff", async context => {
  const { store, add, meta } = await fixture(context, 7);
  for (const id of ["pinned", "permission", "ask", "queued", "active", "selecting", "manual", "old", "running", "status-running"]) add(id);
  add("cutoff", { updatedAt: ago(7) });
  add("empty", { messageCount: 0 });
  add("unknown", { messageCount: undefined });
  add("fraction", { messageCount: 1.5 });
  for (const [id, updatedAt] of [["invalid", "bad"], ["numeric", 0], ["short", "7"], ["future", ago(-1)]]) add(id, { updatedAt });
  add("scheduled", { scheduledRun: true });
  meta.pinned = { pinned: true };
  meta.manual = { archived: true };
  meta.old = { order: 2, manualTitle: true };
  store.setState({ activeSessionId: "active", selectingSessionId: "selecting",
    runningSessions: { local: true }, agentStatuses: { "status-running": { isRunning: true } },
    pendingPermissions: { permission: [{}] }, pendingAsks: { ask: [{}] }, queuedPrompts: { queued: [{}] } });
  await store.getState().bootstrap();
  assert.equal(store.getState().healthOk, true, store.getState().error);
  assert.deepEqual(Object.entries(store.getState().sessionMeta).filter(([, value]) => value.archived).map(([id]) => id).sort(), ["manual", "old"]);
  assert.equal(store.getState().getVisibleSessions().some(session => session.id === "old"), false);
  store.getState().setShowArchived(true);
  assert.ok(store.getState().getVisibleSessions().some(session => session.id === "old"));
  add("plan");
  store.setState({ pendingPlans: { plan: {} } });
  context.mock.timers.tick(600_000);
  await store.getState().refreshSessions();
  assert.equal(store.getState().sessionMeta.plan, undefined);
});

test("auto restore survives a fresh renderer and expires only after newer activity ages out", async context => {
  const { store, add, snapshot, writes, settings } = await fixture(context, 7);
  add("old");
  add("manual");
  await store.getState().bootstrap();
  store.getState().archiveSession("manual");
  store.getState().restoreSession("old");
  store.getState().restoreSession("manual");
  await store.getState().refreshSessions();
  assert.equal(writes.at(-1).sessionMeta.old.autoArchiveExemptThrough, now - 8 * day);
  const { store: reloaded } = await loadRenderer(context);
  await reloaded.getState().bootstrap();
  const archived = id => reloaded.getState().sessionMeta[id]?.archived === true;
  assert.equal(archived("old"), false);
  assert.equal(archived("manual"), true, "manual restore does not create an automatic exemption");
  snapshot.sessions.find(session => session.id === "old").title = "Renamed";
  context.mock.timers.tick(600_000);
  await reloaded.getState().refreshSessions();
  assert.equal(archived("old"), false, "renaming is not activity");
  snapshot.sessions.find(session => session.id === "old").updatedAt = ago(1);
  context.mock.timers.tick(600_000);
  await reloaded.getState().refreshSessions();
  assert.equal(archived("old"), false, "new activity must age past the deadline");
  context.mock.timers.tick(7 * day);
  await reloaded.getState().refreshSessions();
  assert.equal(archived("old"), true);
  reloaded.getState().toggleSessionArchived("old");
  reloaded.getState().archiveSession("old");
  reloaded.getState().restoreSession("old");
  settings.sessionAutoArchiveDays = 14;
  await reloaded.getState().refreshProviders();
  settings.sessionAutoArchiveDays = 7;
  await reloaded.getState().refreshProviders();
  assert.equal(archived("old"), true, "manual re-archive clears the exemption");
});

test("settings refresh scans the fresh catalog, respects Off and throttles unchanged deadlines", async context => {
  const { store, add, snapshot, settings, writes } = await fixture(context);
  add("month", { updatedAt: ago(31) });
  add("week");
  add("just-started");
  add("just-updated");
  await store.getState().bootstrap();
  assert.deepEqual(store.getState().sessionMeta, {});
  settings.sessionAutoArchiveDays = 30;
  await store.getState().refreshProviders();
  assert.equal(store.getState().sessionMeta.month.archived, true);
  snapshot.runningSessionIds.push("just-started");
  snapshot.sessions.find(session => session.id === "just-updated").updatedAt = ago(1);
  settings.sessionAutoArchiveDays = 7;
  store.setState({ settings: { ...settings } });
  await store.getState().refreshProviders();
  assert.equal(store.getState().sessionMeta.week.archived, true);
  assert.equal(store.getState().sessionMeta["just-started"], undefined);
  assert.equal(store.getState().sessionMeta["just-updated"], undefined);
  add("later");
  add("later2");
  const before = writes.length;
  context.mock.timers.tick(599_999);
  await store.getState().refreshSessions();
  assert.equal(writes.length, before);
  context.mock.timers.tick(1);
  await store.getState().refreshSessions();
  assert.equal(writes.length, before + 1);
  assert.equal(writes.at(-1).sessionMeta.later.archived, true);
  assert.equal(writes.at(-1).sessionMeta.later2.archived, true);
  settings.sessionAutoArchiveDays = null;
  await store.getState().refreshProviders();
  add("while-off");
  await store.getState().refreshSessions();
  assert.equal(store.getState().sessionMeta["while-off"], undefined);
  settings.sessionAutoArchiveDays = 7;
  await store.getState().refreshProviders();
  assert.equal(store.getState().sessionMeta["while-off"].archived, true);
});
