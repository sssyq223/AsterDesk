import { readAppSourceSync, readMainSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginSessionWrites } = await import("../electron/main/services/plugin-session-writes.ts");
const { PluginSessionHistoryAccess } = await import("../electron/main/plugin-session-history-access.ts");
const { invalidatePluginSessionScope } = await import("../electron/main/plugin-session-access.ts");

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const protocol = readFileSync(
  join(desktopRoot, "../../packages/shared/src/protocol.ts"),
  "utf8",
);
const api = readFileSync(join(desktopRoot, "src/lib/api.ts"), "utf8");
const app = readAppSourceSync();
const main = readMainSourceSync();

test("plugin session mutations use the host-owned renderer refresh event", () => {
  assert.match(protocol, /sessionsChanged:\s*"asterdesk\/session\/event\/changed"/);
  assert.match(api, /onSessionsChanged:/);
  assert.match(api, /IPC\.event\.sessionsChanged/);
  assert.match(app, /const offSessionsChanged = api\.onSessionsChanged/);
  assert.match(
    app,
    /refreshSessions\(\s*revealImportedProjects \? \{ revealImportedProjects: true \} : undefined,\s*\)\s*\.then\(/,
  );
  assert.match(main, /method === "plugin\.session\.import"/);
  assert.match(main, /method === "plugin\.session\.importBatch"/);
  assert.match(main, /sendToRenderer\(IPC\.event\.sessionsChanged/);
});

const message = { id: "row1", role: "user", content: "hello", createdAt: "2026-12-25T12:00:00Z" };
function harness() {
  const events = [];
  const plugin = { manifest: { id: "demo.edit" }, permissions: new Set(["session.update.all", "session.delete.all"]) };
  const access = new PluginSessionHistoryAccess();
  const state = { pending: 0, busy: false, global: true, locked: false, result: { inserted: true, messageId: "row1" } };
  const host = { call: async (method, input) => {
    assert.equal(state.locked, true);
    assert.equal(input.scope, "all");
    assert.equal(input.pluginId, "demo.edit");
    events.push(method);
    if (state.error) throw state.error;
    return state.result;
  } };
  const session = createPluginSessionWrites({
    getHost: () => host, busy: () => state.busy,
    acquire: async () => {
      state.onAcquire?.();
      state.locked = true;
      return () => { state.locked = false; };
    },
    outbox: {
      assertRecoveryReady: async () => { if (state.unreadable) throw new Error("unreadable"); },
      size: () => state.pending, flush: async () => state.onFlush?.(),
    },
    getSidecar: () => ({ clearProjectInstructionRoot() {}, clearVendorAuthBindings() {},
      call: async (api, { sessionId }) => { assert.ok(state.locked); events.push([api, sessionId]); },
    }),
    invalidate: (id, deleted) => events.push([id, deleted]), notify: event => events.push(event),
    cleanupFailed: () => assert.fail("unexpected cleanup failure"),
  });
  const invoke = (method, params = {}) => access.invoke(plugin, {
    session, isPluginGloballyActive: () => state.global,
  }, `session.${method}`, { ...params, sessionId: "s", scope: "own", pluginId: "spoof" },
  () => true, () => assert.fail(), error => error.code);
  return { state, events, plugin, invoke };
}

test("only committed writes dispose the old session and publish one targeted refresh", async () => {
  const { state, events, invoke } = harness();
  for (const [method, input, result] of [
    ["appendMessage", { message }, { inserted: true, messageId: "row1" }],
    ["replaceMessages", { messages: [] }, { messageCount: 0 }],
    ["truncateFrom", { keepCount: 0 }, { keptCount: 0, discardedCount: 1 }],
    ["deleteMessage", { messageId: "row1" }, { deleted: true, deletedCount: 1 }],
    ["rename", { title: "edited" }, { updated: true }],
    ["delete", {}, { deleted: true }],
  ]) {
    state.result = result;
    assert.deepEqual(await invoke(method, input), method === "appendMessage" ? { messageId: "row1" } : result);
    const reason = `plugin.session.${method}`;
    assert.deepEqual(events.splice(0), [reason,
      ...(method === "rename" ? [] : [["s", method === "delete"], ["agent.disposeSession", "s"]]),
      { reason, pluginId: "demo.edit", sessionId: "s" }]);
    assert.equal(state.locked, false);
  }
  state.result = { inserted: false, messageId: "row1" };
  assert.deepEqual(await invoke("appendMessage", { message }), { messageId: "row1" });
  state.result = { deleted: false, deletedCount: 0 };
  await invoke("deleteMessage", { messageId: "missing" });
  state.result = { discardedCount: 0, keptCount: 1 };
  await invoke("truncateFrom", { keepCount: 1 });
  state.error = new Error("write failed");
  await assert.rejects(invoke("delete"), /write failed/);
  assert.equal(state.locked, false);
  assert.deepEqual(events, ["plugin.session.appendMessage", "plugin.session.deleteMessage",
    "plugin.session.truncateFrom", "plugin.session.delete"]);
});

test("queued writes recheck both the grant and session state after every admission wait", async () => {
  for (const [configure, error] of [
    [s => { s.busy = true; }, /running/],
    [s => { s.onAcquire = () => { s.busy = true; }; }, /running/],
    [s => { s.unreadable = true; }, /unreadable/],
    [s => { s.pending = 1; }, /pending/],
    [(s, p) => { s.onAcquire = () => invalidatePluginSessionScope(p); }, /not granted/],
    [(s, p) => { s.onAcquire = () => p.permissions.clear(); }, /not granted/],
    [s => { s.pending = 1; s.onFlush = () => { s.pending = 0; s.global = false; }; }, /not granted/],
  ]) {
    const { plugin, state, events, invoke } = harness();
    configure(state, plugin);
    await assert.rejects(invoke("appendMessage", { message }), error);
    assert.equal(state.locked, false);
    assert.deepEqual(events, []);
  }
});
