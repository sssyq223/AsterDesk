import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPlanTaskActions } = await import("../electron/main/ipc/plan-task-actions.ts");
const input = { sessionId: "session", taskId: "task", version: 4 };
const interrupted = { id: "task", sessionId: "session", kind: "plan", phase: "interrupted", version: 4 };

function fixture(options = {}) {
  const trace = [];
  let locked = false;
  let busy = options.busy ?? false;
  const result = options.result ?? { ok: true, taskSlot: null };
  const actions = createPlanTaskActions({
    acquireSessionOperation: async (sessionId) => {
      assert.equal(sessionId, "session");
      assert.equal(locked, false);
      locked = true;
      trace.push("lock");
      options.afterLock?.();
      return () => { locked = false; trace.push("release"); };
    },
    isSessionBusy: () => busy,
    request: async (method, params) => {
      assert.equal(locked, true);
      assert.deepEqual(params, input);
      trace.push(method);
      if (options.failure) throw options.failure;
      return result;
    },
    dispatchExecutionForProposal: async (proposalId) => {
      assert.equal(locked, false);
      trace.push(["dispatch", proposalId]);
    },
  });
  return { actions, trace, setBusy: (value) => { busy = value; } };
}

test("resume dispatches a fresh approved attempt after releasing admission", async () => {
  const result = { ok: true, taskSlot: { ...interrupted, phase: "queued", version: 5 }, execution: { proposalId: "proposal", id: "fresh-execution" } };
  const f = fixture({ result });
  assert.equal(await f.actions.resume(input), result);
  assert.deepEqual(f.trace.slice(0, 3), ["lock", "plans.resumeTask", "release"]);
  assert.deepEqual(f.trace[3], ["dispatch", "proposal"]);
});

test("cancel returns explicit null and never dispatches or cancels background workers", async () => {
  const f = fixture();
  assert.deepEqual(await f.actions.cancel(input), { ok: true, taskSlot: null });
  assert.equal(f.trace.length, 3);
});

test("draft resume returns to planning without starting an unapproved execution", async () => {
  const f = fixture({ result: { ok: true, taskSlot: { ...interrupted, phase: "planning", version: 5 } } });
  await f.actions.resume(input);
  assert.equal(f.trace.length, 3);
});

test("busy check runs under the lock and releases it without mutating the host", async () => {
  const f = fixture({ busy: true });
  await assert.rejects(f.actions.cancel(input), /session busy/);
  assert.deepEqual(f.trace, ["lock", "release"]);
  f.setBusy(false);
  await f.actions.cancel(input);
  assert.equal(f.trace[3], "plans.cancelTask");
});

test("stale identity/version failures remain visible and do not publish or dispatch", async () => {
  const failure = new Error("TASK_SLOT_STALE");
  const f = fixture({ failure });
  await assert.rejects(f.actions.resume(input), (error) => error === failure);
  assert.deepEqual(f.trace, ["lock", "plans.resumeTask", "release"]);
});


test("failed admission after resume leaves the Host-owned queued task visible", async () => {
  const result = { ok: true, taskSlot: { ...interrupted, phase: "queued", version: 5 }, execution: { proposalId: "proposal" } };
  const actions = createPlanTaskActions({
    acquireSessionOperation: async () => () => {}, isSessionBusy: () => false,
    request: async () => result,
    dispatchExecutionForProposal: async () => { throw new Error("admission failed"); },
  });
  await assert.rejects(actions.resume(input), /admission failed/);
  assert.equal(result.taskSlot.phase, "queued");
});

test("invalid IDs and versions never reach Host mutation", async () => {
  const f = fixture();
  for (const invalid of [null, {}, { ...input, sessionId: "" }, { ...input, taskId: "" },
    { ...input, version: 0 }, { ...input, version: 1.5 }, { ...input, version: Number.NaN }]) {
    await assert.rejects(f.actions.cancel(invalid));
  }
  assert.deepEqual(f.trace, []);
});

test("invalid task actions cannot acquire the session or reach the host", async () => {
  for (const bad of [{ ...input, sessionId: "" }, { ...input, taskId: " " }, { ...input, version: 0 }, { ...input, version: 1.2 }]) {
    const f = fixture();
    await assert.rejects(f.actions.resume(bad), /invalid task action/);
    assert.deepEqual(f.trace, []);
  }
});
