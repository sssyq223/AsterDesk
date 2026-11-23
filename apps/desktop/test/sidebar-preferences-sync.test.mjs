import assert from "node:assert/strict";
import test from "node:test";
import { createSidebarPreferencesSync } from "../src/lib/sidebar-preferences-sync.ts";

const empty = () => ({ sessionMeta: {}, projectMeta: {}, projectSort: "recent", sessionView: { sort: "recent", archived: false }, openProjectPaths: [], recentProjects: [] });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function harness(t, { legacy = empty(), saved = empty(), outbox, load, save } = {}) {
  const calls = [], errors = [];
  const sync = createSidebarPreferencesSync({ legacy,
    transport: {
      load: load ?? (async () => ({ dataDirectory: "profile-a", preferences: saved })),
      save: async patch => { calls.push(structuredClone(patch)); return save ? save(patch) : saved; },
    },
    readOutbox: () => outbox,
    writeOutbox: value => { outbox = structuredClone(value); },
    onError: error => errors.push(error),
  });
  t.after(() => sync.dispose());
  return { sync, calls, errors, outbox: () => outbox };
}

test("database wins over stale local pins and projects, including intentionally empty lists", async t => {
  const legacy = { ...empty(), sessionMeta: { old: { pinned: true } }, openProjectPaths: ["D:/old"] };
  const h = harness(t, { legacy });
  assert.deepEqual(await h.sync.initialize(), empty());
  assert.equal(h.calls.length, 0);
});

test("edits during hydration preserve unrelated database entries", async t => {
  const ready = deferred();
  const h = harness(t, { load: () => ready.promise });
  const init = h.sync.initialize();
  h.sync.save({ ...empty(), sessionMeta: { new: { pinned: true } } });
  ready.resolve({ dataDirectory: "profile-a", preferences: { ...empty(), sessionMeta: { existing: { pinned: true } } } });
  const result = await init;
  assert.deepEqual(Object.keys(result.sessionMeta).sort(), ["existing", "new"]);
  await h.sync.flush();
  assert.deepEqual(h.calls, [{ sessionMeta: { new: { pinned: true } } }]);
});

test("rapid unpin and project close are serialized and cached until acknowledgement", async t => {
  const gate = deferred();
  const h = harness(t, { save: () => h.calls.length === 1 ? gate.promise : empty() });
  await h.sync.initialize();
  const pinned = { ...empty(), sessionMeta: { one: { pinned: true } }, openProjectPaths: ["D:/project"] };
  h.sync.save(pinned);
  const closed = { ...pinned, sessionMeta: { one: { pinned: false } }, openProjectPaths: [] };
  h.sync.save(closed);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.outbox().patch, { sessionMeta: { one: { pinned: false } }, openProjectPaths: [] });
  gate.resolve(empty());
  await h.sync.flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].sessionMeta.one.pinned, false);
  assert.deepEqual(h.calls[1].openProjectPaths, []);
  assert.equal(h.outbox(), undefined);
  assert.deepEqual(await h.sync.initialize(), closed);
});

test("failed writes retain an outbox, newer edits win on retry", async t => {
  let fail = true;
  const h = harness(t, { save: async () => { if (fail) throw Error("offline"); return empty(); } });
  await h.sync.initialize();
  h.sync.save({ ...empty(), sessionMeta: { one: { pinned: true } } });
  await h.sync.flush();
  assert.equal(h.errors.length, 1);
  assert.equal(h.outbox().patch.sessionMeta.one.pinned, true);
  fail = false;
  h.sync.save({ ...empty(), sessionMeta: { one: { pinned: false } } });
  await h.sync.flush();
  assert.equal(h.calls.at(-1).sessionMeta.one.pinned, false);
  assert.equal(h.outbox(), undefined);
});

test("failed writes retry automatically after the transport recovers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fail = true;
  const h = harness(t, { save: async () => { if (fail) throw Error("offline"); return empty(); } });
  await h.sync.initialize();
  h.sync.save({ ...empty(), projectSort: "manual" });
  await h.sync.flush();
  fail = false;
  t.mock.timers.tick(3000);
  await h.sync.flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.outbox(), undefined);
});

test("interrupted saves replay only into the same data directory", async t => {
  const patch = { sessionMeta: { one: { pinned: true } }, recentProjects: [{ path: "D:/p", name: "P", openedAt: 1 }] };
  const same = harness(t, { outbox: { dataDirectory: "profile-a", patch } });
  const restored = await same.sync.initialize();
  await same.sync.flush();
  assert.equal(restored.sessionMeta.one.pinned, true);
  assert.deepEqual(restored.recentProjects, patch.recentProjects);
  assert.deepEqual(same.calls, [patch]);
  const other = harness(t, { outbox: { dataDirectory: "profile-b", patch } });
  assert.deepEqual(await other.sync.initialize(), empty());
  assert.equal(other.calls.length, 0);
});

test("load failure can retry without dropping edits", async t => {
  let count = 0;
  const h = harness(t, { load: async () => { if (!count++) throw Error("offline"); return { dataDirectory: "profile-a", preferences: empty() }; } });
  await assert.rejects(h.sync.initialize(), /offline/);
  h.sync.save({ ...empty(), projectMeta: { "D:/p": { pinned: true, collapsed: true } } });
  assert.equal((await h.sync.initialize()).projectMeta["D:/p"].pinned, true);
  await h.sync.flush();
  assert.equal(h.calls.length, 1);
});

test("independent recent-project updates preserve hydrated pins without reading localStorage", async t => {
  const saved = { ...empty(), sessionMeta: { one: { pinned: true } } };
  const h = harness(t, { saved });
  await h.sync.initialize();
  h.sync.saveRecentProjects([{ path: "D:/p", name: "P", openedAt: 1 }]);
  const { recentProjects, ...sidebar } = saved;
  h.sync.saveSidebar({ ...sidebar, projectSort: "name" });
  await h.sync.flush();
  const state = await h.sync.initialize();
  assert.equal(state.sessionMeta.one.pinned, true);
  assert.equal(state.recentProjects.length, 1);
  assert(h.calls.every(patch => !patch.sessionMeta));
});
