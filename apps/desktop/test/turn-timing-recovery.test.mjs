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
