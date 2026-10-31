import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { projectRuntimeTurnTimings, resolveTurnProcessTiming, turnElapsedSeconds } = await import("../src/lib/turn-process.ts");
const historical = { startedAt: 1000, endedAt: 15000 };
const request = { id: "request", createdAt: new Date(1000).toISOString() };

test("runtime identity change drops the previous terminal time and status", () => {
  for (const status of ["completed", "failed"]) {
    const previous = new Map([[request.id, { turnId: "old", startedAt: 1000, endedAt: 5000, status }]]);
    const next = projectRuntimeTurnTimings(previous, request, "new", { turnId: "old", finishedAt: 5000, status }, 10000);
    assert.deepEqual(next.get(request.id), { turnId: "new", startedAt: 10000 });
    assert.equal(previous.get(request.id).endedAt, 5000);
    const settled = projectRuntimeTurnTimings(next, request, "new", { turnId: "new", finishedAt: 16000, status: "completed" }, 10000);
    assert.equal(turnElapsedSeconds(settled.get(request.id), false, 20000), 6);
  }
});

test("nonfinite runtime start uses the request timestamp", () => {
  for (const invalid of [NaN, Infinity, -Infinity]) {
    const next = projectRuntimeTurnTimings(new Map(), request, "new", undefined, invalid);
    assert.equal(next.get(request.id).startedAt, 1000);
  }
});

test("invalid cached finish cannot hide a valid historical duration", () => {
  for (const endedAt of [NaN, Infinity, 500]) {
    const timing = resolveTurnProcessTiming({ startedAt: 1000, endedAt }, historical, false);
    assert.deepEqual(timing, historical);
    assert.equal(turnElapsedSeconds(timing, false, 20000), 14);
  }
});

test("invalid cached start falls back before validating the terminal timestamp", () => {
  assert.deepEqual(resolveTurnProcessTiming({ startedAt: NaN, endedAt: 15000 }, historical, false), historical);
});

test("settled cache newer than all history falls back to a coherent pair", () => {
  const timing = resolveTurnProcessTiming({ startedAt: 20000, endedAt: 5000 }, historical, false);
  assert.deepEqual(timing, historical);
  assert.deepEqual(timing, resolveTurnProcessTiming(undefined, historical, false));
});

test("a valid recorded runtime duration remains authoritative", () => {
  const runtime = { startedAt: 2000, endedAt: 18000 };
  assert.deepEqual(resolveTurnProcessTiming(runtime, historical, false), runtime);
});

test("active clock retains its start and keeps ticking without a terminal event", () => {
  const timing = resolveTurnProcessTiming({ startedAt: 20000 }, historical, true);
  assert.deepEqual(timing, { startedAt: 20000, endedAt: undefined });
  assert.equal(turnElapsedSeconds(timing, true, 24000), 4);
  assert.equal(turnElapsedSeconds(timing, true, 25000), 5);
});

test("missing historical time never fabricates a completed duration", () => {
  const timing = resolveTurnProcessTiming({ startedAt: 1000, endedAt: 500 }, {}, false);
  assert.equal(turnElapsedSeconds(timing, false, 20000), undefined);
});


test("first runtime adoption preserves elapsed send time through reconnect and completion", () => {
  const pending = projectRuntimeTurnTimings(new Map(), request, undefined, undefined);
  assert.equal(pending.get(request.id).startedAt, 1000);
  const adopted = projectRuntimeTurnTimings(pending, request, "first", undefined, 61000);
  assert.deepEqual(adopted.get(request.id), { turnId: "first", startedAt: 1000 });
  assert.equal(turnElapsedSeconds(adopted.get(request.id), true, 62000), 61);
  const reconnected = projectRuntimeTurnTimings(adopted, request, "first", undefined, 65000);
  assert.equal(reconnected, adopted);
  const done = projectRuntimeTurnTimings(reconnected, undefined, undefined,
    { turnId: "first", finishedAt: 70000, status: "completed" });
  assert.deepEqual(done.get(request.id), { turnId: "first", startedAt: 1000, endedAt: 70000, status: "completed" });
  assert.equal(pending.get(request.id).turnId, "pending:request");
});

test("pending clock survives optimistic message id replacement", () => {
  const previous = new Map([["optimistic", { turnId: "pending:optimistic", startedAt: 1000 }]]);
  const next = projectRuntimeTurnTimings(previous, { ...request, id: "durable" }, "first", undefined, 61000);
  assert.deepEqual(next.get("durable"), { turnId: "first", startedAt: 1000 });
});

test("same-turn steering retains the established clock when status arrives late", () => {
  const previous = new Map([[request.id, { turnId: "first", startedAt: 1000 }]]);
  const next = projectRuntimeTurnTimings(previous, { ...request, id: "steering", createdAt: new Date(60000).toISOString() }, "first", undefined, 61000);
  assert.equal(next.get("steering").startedAt, 1000);
});

test("a different real runtime identity does not inherit unfinished attempt time", () => {
  const previous = new Map([[request.id, { turnId: "old", startedAt: 1000 }]]);
  const next = projectRuntimeTurnTimings(previous, request, "new", undefined, 61000);
  assert.deepEqual(next.get(request.id), { turnId: "new", startedAt: 61000 });
});


test("a new background request cannot adopt an idle history pending clock", () => {
  const oldStart = 1793325313479;
  const newStart = 1793326615344;
  const previous = new Map([["old-request", { turnId: "pending:old-request", startedAt: oldStart }]]);
  const next = projectRuntimeTurnTimings(previous,
    { id: "background-request", createdAt: new Date(newStart).toISOString() }, "background", undefined, newStart);
  assert.equal(next.get("background-request").startedAt, newStart);
  assert.equal(turnElapsedSeconds(next.get("background-request"), true, newStart + 18000), 18);
  assert.equal(previous.get("old-request").startedAt, oldStart);
});

test("a new pending request ignores the previous runtime timestamp without an identity", () => {
  const nextRequest = { id: "next", createdAt: new Date(61000).toISOString() };
  for (const activeTurnId of [undefined, "old"]) {
    const next = projectRuntimeTurnTimings(new Map(), nextRequest, activeTurnId,
      { turnId: "old", finishedAt: 50000, status: "completed" }, 1000);
    assert.deepEqual(next.get("next"), { turnId: "pending:next", startedAt: 61000 });
    assert.equal(projectRuntimeTurnTimings(next, nextRequest, "new", undefined, 65000).get("next").startedAt, 61000);
  }
});

test("status before the next prompt cannot carry pending history across a terminal boundary", () => {
  const previous = new Map([[request.id, { turnId: "pending:request", startedAt: 1000 }]]);
  const result = { turnId: "old", finishedAt: 50000, status: "completed" };
  const statusFirst = projectRuntimeTurnTimings(previous, request, "new", result, 61000);
  assert.equal(statusFirst.get(request.id).startedAt, 61000);
  const promptLater = projectRuntimeTurnTimings(statusFirst,
    { id: "new-request", createdAt: new Date(61001).toISOString() }, "new", result, 61000);
  assert.equal(promptLater.get("new-request").startedAt, 61000);
});

test("unrelated pending messages cannot replace a matching hydration candidate", () => {
  const previous = new Map([
    ["optimistic", { turnId: "pending:optimistic", startedAt: 1000 }],
    ["other", { turnId: "pending:other", startedAt: 500 }],
  ]);
  const next = projectRuntimeTurnTimings(previous, { ...request, id: "durable" }, "first", undefined, 61000);
  assert.equal(next.get("durable").startedAt, 1000);
});


test("same request id retains pending send time after durable timestamp hydration", () => {
  const pending = projectRuntimeTurnTimings(new Map(), request, undefined, undefined);
  const hydrated = { ...request, createdAt: new Date(60000).toISOString() };
  const next = projectRuntimeTurnTimings(pending, hydrated, "first", undefined, 61000);
  assert.equal(next.get(request.id).startedAt, 1000);
});
