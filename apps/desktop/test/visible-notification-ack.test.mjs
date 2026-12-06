import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const notification = (id, sessionId = "a", kind = "task.completed") => ({
  id, sessionId, kind, sessionTitle: sessionId, turnId: id, createdAt: "2026-12-06T10:00:00Z",
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function fixture(t, notifications = [notification("completed")]) {
  const previous = globalThis.document;
  const visibility = { visible: true, focused: true };
  globalThis.document = {
    get visibilityState() { return visibility.visible ? "visible" : "hidden"; },
    hasFocus: () => visibility.focused,
  };
  t.after(() => { globalThis.document = previous; });
  let state = { page: "chat", activeSessionId: "a", notifications,
    unreadNotificationCount: notifications.length, sessionOutcomes: { a: "completed" } };
  const reads = [];
  const api = { markNotificationRead: async id => { reads.push(id); return { ok: true }; } };
  const cache = new Map();
  const load = path => {
    if (cache.has(path)) return cache.get(path);
    const exports = {};
    cache.set(path, exports);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    new Function("require", "exports", code)(id => {
      if (id.endsWith("/api")) return { api };
      if (id === "i18next") return { t: key => key };
      if (id.endsWith("/memory-notification")) return { openMemoryConfirmation: () => {} };
      if (id === "@asterdesk/shared") return load(resolve(src, "../../../packages/shared/src/index.ts"));
      if (!id.startsWith(".")) return createRequire(path)(id);
      const base = resolve(dirname(path), id.replace(/\.js$/, ".ts"));
      const target = [base, `${base}.ts`, resolve(base, "index.ts")].find(existsSync);
      assert.ok(target, id);
      return load(target);
    }, exports);
    return exports;
  };
  const { createCatalogSlice } = load(resolve(src, "stores/slices/catalog-slice.ts"));
  Object.assign(state, createCatalogSlice({
    get: () => state, set: update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    catalogRuntime: {}, sessionRuntime: {}, decorateSessions: rows => rows,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
  }));
  return { get: () => state, patch: update => { state = { ...state, ...update }; }, visibility, reads, api,
    acknowledge: () => state.acknowledgeVisibleSessionNotifications() };
}

test("returning focus to the selected chat reads ordinary outcomes without reselecting it", async t => {
  const f = fixture(t, [notification("completed"), notification("failed", "a", "task.failed"),
    notification("other", "b"), notification("memory", "a", "memory.pending")]);
  f.visibility.focused = false;
  await f.acknowledge();
  assert.deepEqual(f.reads, []);
  f.visibility.focused = true;
  await f.acknowledge();
  assert.deepEqual(f.reads, ["completed", "failed"]);
  assert.equal(f.get().unreadNotificationCount, 2);
  assert.equal(f.get().sessionOutcomes.a, undefined);
  assert.equal(f.get().notifications.find(item => item.id === "other").readAt, undefined);
  assert.equal(f.get().notifications.find(item => item.id === "memory").readAt, undefined);
});

test("hidden, unfocused, non-chat and pending selection never acknowledge results", async t => {
  const f = fixture(t);
  for (const patch of [{ page: "settings" }, { selectingSessionId: "b" }, { activeSessionId: null }]) {
    f.patch({ page: "chat", activeSessionId: "a", selectingSessionId: undefined, ...patch });
    await f.acknowledge();
  }
  f.patch({ page: "chat", activeSessionId: "a", selectingSessionId: undefined });
  f.visibility.visible = false;
  await f.acknowledge();
  assert.deepEqual(f.reads, []);
});

test("focus and visibility events coalesce overlapping acknowledgement attempts", async t => {
  const f = fixture(t), pending = deferred();
  f.api.markNotificationRead = id => { f.reads.push(id); return pending.promise; };
  const first = f.acknowledge(), second = f.acknowledge();
  pending.resolve({ ok: true });
  await Promise.all([first, second]);
  assert.deepEqual(f.reads, ["completed"]);
  assert.equal(f.get().unreadNotificationCount, 0);
});

test("changing session during acknowledgement leaves remaining old-session results unread", async t => {
  const f = fixture(t, [notification("first"), notification("second")]), pending = deferred();
  f.api.markNotificationRead = id => { f.reads.push(id); return pending.promise; };
  const work = f.acknowledge();
  f.patch({ activeSessionId: "b" });
  pending.resolve({ ok: true });
  await work;
  assert.deepEqual(f.reads, ["first"]);
  assert.equal(f.get().notifications.find(item => item.id === "second").readAt, undefined);
});

test("failed acknowledgement remains unread and can retry on the next focus", async t => {
  const f = fixture(t);
  f.api.markNotificationRead = async () => { throw new Error("Host unavailable"); };
  await assert.rejects(f.acknowledge(), /Host unavailable/);
  assert.equal(f.get().unreadNotificationCount, 1);
  assert.equal(f.get().notifications[0].readAt, undefined);
  f.api.markNotificationRead = async id => { f.reads.push(id); return { ok: true }; };
  await f.acknowledge();
  assert.equal(f.get().unreadNotificationCount, 0);
});

test("host rejection preserves unread state and the sidebar outcome", async t => {
  const f = fixture(t);
  f.api.markNotificationRead = async () => ({ ok: false });
  await assert.rejects(f.acknowledge());
  assert.equal(f.get().unreadNotificationCount, 1);
  assert.equal(f.get().sessionOutcomes.a, "completed");
});

test("ordinary acknowledgement preserves reports until the explicit report focus path runs", async t => {
  const report = { ...notification("report"), assistantReport: { taskMessageId: "task", callbackMessageId: "callback" } };
  const f = fixture(t, [notification("ordinary"), report]);
  await f.acknowledge();
  assert.deepEqual(f.reads, ["ordinary"]);
  assert.equal(f.get().notifications.find(item => item.id === "report").readAt, undefined);
  await f.get().acknowledgeVisibleAssistantReports();
  assert.deepEqual(f.reads, ["ordinary", "report"]);
  assert.equal(f.get().unreadNotificationCount, 0);
});

test("report arrivals during transcript loading stay unread until focus can acknowledge the loaded chat", async t => {
  const f = fixture(t, []);
  f.patch({ selectingSessionId: "a" });
  f.get().showToast = () => {};
  f.get().receiveNotification({ ...notification("report"), assistantReport: { taskMessageId: "task", callbackMessageId: "callback" } });
  await f.get().acknowledgeVisibleAssistantReports();
  assert.deepEqual(f.reads, []);
  f.patch({ selectingSessionId: undefined });
  await f.get().acknowledgeVisibleAssistantReports();
  assert.deepEqual(f.reads, ["report"]);
});
