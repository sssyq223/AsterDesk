import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { firstTurnRequest, projectRuntimeTurnTimings, resolveTurnProcessTiming, turnElapsedSeconds } = await import("../src/lib/turn-process.ts");
const { queuedTurnStartingMessage } = await import("../src/lib/queued-turn-presentation.ts");
const historical = { startedAt: 1000, endedAt: 15000 };
const request = { id: "request", role: "user", content: "Original", createdAt: new Date(1000).toISOString() };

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
  const steering = { ...request, id: "steering", steering: true, createdAt: new Date(60000).toISOString() };
  const next = projectRuntimeTurnTimings(previous, firstTurnRequest([request, steering]), "first", undefined, 61000);
  assert.equal(next.get(request.id).startedAt, 1000);
  assert.equal(next.has("steering"), false);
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
    { id: "new-request", createdAt: new Date(61001).toISOString() }, "new", result, 61000, [request]);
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


const laterRequest = { ...request, id: "next", content: "Next", createdAt: new Date(721000).toISOString() };

test("new ordinary and queued requests never inherit an unfinished runtime identity", () => {
  for (const prompt of [laterRequest, queuedTurnStartingMessage(laterRequest)]) {
    const previous = projectRuntimeTurnTimings(new Map(), request, "old", undefined, 1000);
    const rows = [request, prompt];
    const next = projectRuntimeTurnTimings(previous, firstTurnRequest(rows), "old", undefined, 1000, rows);
    assert.deepEqual(next.get(prompt.id), { turnId: "pending:next", startedAt: 721000 });
    assert.equal(turnElapsedSeconds(next.get(prompt.id), true, 722000), 1);
    const repeated = projectRuntimeTurnTimings(next, prompt, "old", undefined, 1000, rows);
    assert.equal(repeated, next);
    const adopted = projectRuntimeTurnTimings(repeated, prompt, "new", undefined, 723000, rows);
    assert.equal(adopted.get(prompt.id).startedAt, 721000);
    assert.equal(adopted.get(prompt.id).turnId, "new");
    assert.equal(previous.get(request.id).startedAt, 1000);
  }
});

test("identical timestamps do not merge two retained ordinary requests", () => {
  const prompt = { ...request, id: "distinct" };
  const previous = projectRuntimeTurnTimings(new Map(), request, "old", undefined, 1000);
  const next = projectRuntimeTurnTimings(previous, prompt, "old", undefined, 1000, [request, prompt]);
  assert.equal(next.get(prompt.id).turnId, "pending:distinct");
});

test("active optimistic ID replacement retains the clock when the old row is replaced", () => {
  const previous = projectRuntimeTurnTimings(new Map(), request, "old", undefined, 1000);
  const canonical = { ...request, id: "canonical" };
  const next = projectRuntimeTurnTimings(previous, canonical, "old", undefined, 61000, [canonical]);
  assert.equal(next.get(canonical.id).startedAt, 1000);
  assert.equal(next.get(canonical.id).turnId, "old");
});

test("cold recovery requires output evidence before adopting the historical request", () => {
  const recovered = projectRuntimeTurnTimings(new Map(), request, "old", undefined, 1000, [request]);
  assert.equal(recovered.get(request.id).turnId, "pending:request");
  const output = { id: "output", role: "assistant", content: "Answer", status: "streaming", createdAt: new Date(2000).toISOString() };
  const confirmed = projectRuntimeTurnTimings(recovered, request, "old", undefined, 1000, [request, output]);
  assert.equal(confirmed.get(request.id).turnId, "old");
  for (const prompt of [laterRequest, queuedTurnStartingMessage(laterRequest)]) {
    const recovered = projectRuntimeTurnTimings(new Map(), prompt, "old", undefined, 1000, [request, prompt]);
    assert.equal(recovered.get(prompt.id).turnId, "pending:next");
    assert.equal(recovered.get(prompt.id).startedAt, 721000);
  }
});

test("old terminal metadata settles only the old request during handoff", () => {
  const old = projectRuntimeTurnTimings(new Map(), request, "old", undefined, 1000);
  const pending = projectRuntimeTurnTimings(old, laterRequest, "old", undefined, 1000, [request, laterRequest]);
  const done = projectRuntimeTurnTimings(pending, laterRequest, "old",
    { turnId: "old", finishedAt: 722000, status: "completed" }, 1000, [request, laterRequest]);
  assert.equal(done.get(request.id).endedAt, 722000);
  assert.deepEqual(done.get(laterRequest.id), { turnId: "pending:next", startedAt: 721000 });
  const adopted = projectRuntimeTurnTimings(done, laterRequest, "new",
    { turnId: "old", finishedAt: 722000, status: "completed" }, 723000, [request, laterRequest]);
  assert.equal(adopted.get(laterRequest.id).startedAt, 721000);
});


test("pending ID and timestamp replacement retains the send clock before status", () => {
  const pending = projectRuntimeTurnTimings(new Map(), request, undefined, undefined);
  const canonical = { ...request, id: "canonical", createdAt: new Date(60000).toISOString() };
  const hydrated = projectRuntimeTurnTimings(pending, canonical, undefined, undefined, undefined, [canonical], request.id);
  assert.equal(hydrated.get(canonical.id).startedAt, 1000);
  const adopted = projectRuntimeTurnTimings(hydrated, canonical, "first", undefined, 61000, [canonical], canonical.id);
  assert.equal(adopted.get(canonical.id).startedAt, 1000);
});

test("status-first ownership transfers only once, not to a third ordinary request", () => {
  const result = { turnId: "old", finishedAt: 50000, status: "completed" };
  const pending = projectRuntimeTurnTimings(new Map(), request, undefined, undefined);
  const statusFirst = projectRuntimeTurnTimings(pending, request, "new", result, 61000, [request]);
  const prompt = { ...laterRequest, createdAt: new Date(61001).toISOString() };
  const adopted = projectRuntimeTurnTimings(statusFirst, prompt, "new", result, 61000, [request, prompt]);
  assert.equal(adopted.get(prompt.id).turnId, "new");
  const third = { ...laterRequest, id: "third" };
  const next = projectRuntimeTurnTimings(adopted, third, "new", result, 61000, [request, prompt, third]);
  assert.equal(next.get(third.id).turnId, "pending:third");
});


for (const keepResult of [false, true]) {
  test(`status-first preserves terminal history with result ${keepResult ? "retained" : "cleared by agent_start"}`, () => {
    const oldTiming = { turnId: "old", startedAt: 1000, endedAt: 50000, status: "completed" };
    const previous = new Map([[request.id, oldTiming]]);
    const result = keepResult ? { turnId: "old", finishedAt: 50000, status: "completed" } : undefined;
    let next = projectRuntimeTurnTimings(previous, request, "new", result, 61000, [request], request.id);
    assert.equal(next.get(request.id), oldTiming, "status alone cannot rewrite historical duration");
    next = projectRuntimeTurnTimings(next, request, "new", result, 61000, [request], request.id);
    const prompt = { ...laterRequest, createdAt: new Date(61001).toISOString() };
    next = projectRuntimeTurnTimings(next, prompt, "new", result, 61000, [request, prompt], request.id);
    for (let i = 0; i < 3; i++) next = projectRuntimeTurnTimings(next, prompt, "new", result, 61000, [request, prompt], prompt.id);
    assert.deepEqual(next.get(prompt.id), { turnId: "new", startedAt: 61000 });
    next = projectRuntimeTurnTimings(next, undefined, undefined,
      { turnId: "new", finishedAt: 70000, status: "completed" }, undefined, [request, prompt], prompt.id);
    assert.equal(next.get(request.id), oldTiming);
    assert.equal(turnElapsedSeconds(next.get(request.id), false, 80000), 49);
    assert.deepEqual(next.get(prompt.id), { turnId: "new", startedAt: 61000, endedAt: 70000, status: "completed" });
  });
}

test("same-request retry adopts a new runtime when new assistant output confirms ownership", () => {
  const previous = new Map([[request.id, { turnId: "old", startedAt: 1000, endedAt: 50000, status: "failed" }]]);
  const waiting = projectRuntimeTurnTimings(previous, request, "retry", undefined, 61000, [request], request.id);
  const output = { id: "retry-output", role: "assistant", content: "Retrying", status: "streaming", createdAt: new Date(62000).toISOString() };
  const retry = projectRuntimeTurnTimings(waiting, request, "retry", undefined, 61000, [request, output], request.id);
  assert.deepEqual(retry.get(request.id), { turnId: "retry", startedAt: 61000 });
  const done = projectRuntimeTurnTimings(retry, undefined, undefined, { turnId: "retry", finishedAt: 70000, status: "completed" });
  assert.equal(turnElapsedSeconds(done.get(request.id), false, 80000), 9);
});


test("provisional adoption after a runtime identity gap preserves this request's pending send time", () => {
  const previous = new Map([[request.id, { turnId: "old", startedAt: 1000, endedAt: 50000, status: "completed" }]]);
  const observed = projectRuntimeTurnTimings(previous, request, "new", undefined, 61000, [request]);
  const prompt = { ...laterRequest, createdAt: new Date(51000).toISOString() };
  const pending = projectRuntimeTurnTimings(observed, prompt, undefined, undefined, undefined, [request, prompt], request.id);
  assert.equal(pending.get(prompt.id).startedAt, 51000);
  const adopted = projectRuntimeTurnTimings(pending, prompt, "new", undefined, 61000, [request, prompt], prompt.id);
  assert.deepEqual(adopted.get(prompt.id), { turnId: "new", startedAt: 51000 });
  const unrelated = { ...prompt, id: "unrelated", createdAt: new Date(52000).toISOString() };
  const separate = projectRuntimeTurnTimings(pending, unrelated, "new", undefined, 61000, [request, prompt, unrelated], prompt.id);
  assert.notEqual(separate.get(unrelated.id).startedAt, 51000, "another retained request's pending time is not continuity");
});

test("cold status-first without identity never assigns the new terminal result to old history", () => {
  let timings = projectRuntimeTurnTimings(new Map(), request, "new", undefined, 61000, [request]);
  assert.notEqual(timings.get(request.id)?.turnId, "new");
  timings = projectRuntimeTurnTimings(timings, request, "new", undefined, 61000, [request], request.id);
  assert.notEqual(timings.get(request.id)?.turnId, "new", "repeat status is not ownership evidence");
  const prompt = { ...laterRequest, createdAt: new Date(61001).toISOString() };
  timings = projectRuntimeTurnTimings(timings, prompt, "new", undefined, 61000, [request, prompt], request.id);
  assert.equal(timings.get(prompt.id).turnId, "pending:next", "an unknown cold turn cannot bind from another prompt alone");
  const noOutput = projectRuntimeTurnTimings(timings, undefined, undefined, { turnId: "new", finishedAt: 70000, status: "completed" });
  assert.equal(noOutput.get(request.id)?.endedAt, undefined);
  assert.equal(noOutput.get(prompt.id)?.endedAt, undefined);
  const output = { id: "next-output", role: "assistant", content: "Answer", status: "streaming", createdAt: new Date(62000).toISOString() };
  timings = projectRuntimeTurnTimings(timings, prompt, "new", undefined, 61000, [request, prompt, output], prompt.id);
  assert.equal(timings.get(prompt.id).turnId, "new", "output releases conservative waiting");
  timings = projectRuntimeTurnTimings(timings, undefined, undefined, { turnId: "new", finishedAt: 70000, status: "completed" });
  assert.equal(timings.get(request.id)?.endedAt, undefined);
  assert.equal(timings.get(prompt.id).endedAt, 70000);
});

test("cold long-preparation request is acknowledged by its assistant output without losing send time", () => {
  const pending = projectRuntimeTurnTimings(new Map(), request, "new", undefined, 61000, [request]);
  const output = { id: "first-output", role: "assistant", content: "Answer", status: "streaming", createdAt: new Date(62000).toISOString() };
  const adopted = projectRuntimeTurnTimings(pending, request, "new", undefined, 61000, [request, output], request.id);
  assert.deepEqual(adopted.get(request.id), { turnId: "new", startedAt: 1000 });
});
