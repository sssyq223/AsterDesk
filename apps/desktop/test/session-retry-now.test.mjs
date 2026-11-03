import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { IPC } from "@asterdesk/shared";
import i18n from "i18next";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createInitialState } = await import("../src/stores/slices/initial-state.ts");
const { en } = await import("../../../packages/i18n/src/locales/en/index.ts");
const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
await i18n.init({ lng: "zh-CN", resources: {
  en: { translation: en }, "zh-CN": { translation: zhCN },
} });

function fixture(reply) {
  const calls = [], toasts = [];
  let state = {
    ...createInitialState(), activeSessionId: "source", isRunning: true,
    runningSessions: { source: true },
    messages: [{ id: "prompt", role: "user", content: "synthetic prompt" }],
    error: "existing error", errorCode: "EXISTING",
    showToast: (message, options) => toasts.push([message, options]),
  };
  const slice = createSessionSlice({
    get: () => state,
    set: () => assert.fail("Retry acknowledgement must not mutate session state"),
  });
  globalThis.window = { piDesktop: { invoke: async (channel, input) => {
    calls.push([channel, input]);
    assert.equal(channel, IPC.invoke.agentRetryNow, "No prompt, abort, or restart IPC");
    return { ok: true, data: await reply() };
  } } };
  return { slice, calls, toasts, state: () => state,
    navigate: (selecting = false) => {
      state = { ...state, ...(selecting
        ? { selectingSessionId: "other" }
        : { activeSessionId: "other" }), error: "other session error" };
    },
    clearSession: () => { state = { ...state, activeSessionId: null }; },
  };
}

for (const requested of [true, false]) {
  test(`retryNow requested=${requested} reports accurate acknowledgement without extra prompt`, async () => {
    const f = fixture(async () => ({ requested }));
    const before = f.state();
    await f.slice.retryNow();
    assert.deepEqual(f.calls, [[IPC.invoke.agentRetryNow, { sessionId: "source" }]]);
    assert.deepEqual(f.toasts, [[requested ? "已请求立即重试" : "当前没有可立即唤醒的重试等待", { variant: "info" }]]);
    assert.equal(f.state(), before);
  });
}

for (const error of [new Error("transport unavailable"), "transport unavailable"]) {
  test(`retryNow catches ${typeof error} rejection and reports an explicit error`, async () => {
    const f = fixture(async () => { throw error; });
    const before = f.state();
    await assert.doesNotReject(f.slice.retryNow());
    assert.deepEqual(f.toasts, [["请求立即重试失败：transport unavailable", { variant: "error" }]]);
    assert.equal(f.calls.length, 1);
    assert.equal(f.state(), before);
  });
}

for (const result of [true, false, "throw"]) {
  for (const selecting of [false, true]) {
    test(`late ${result} reply does not leak feedback into ${selecting ? "pending" : "completed"} navigation`, async () => {
      let resolve, reject;
      const reply = new Promise((yes, no) => { resolve = yes; reject = no; });
      const f = fixture(() => reply);
      const pending = f.slice.retryNow();
      f.navigate(selecting);
      const afterNavigation = f.state();
      if (result === "throw") reject(new Error("late failure"));
      else resolve({ requested: result });
      await assert.doesNotReject(pending);
      assert.deepEqual(f.calls, [[IPC.invoke.agentRetryNow, { sessionId: "source" }]]);
      assert.deepEqual(f.toasts, []);
      assert.equal(f.state(), afterNavigation);
    });
  }
}

test("no active session does not invoke IPC", async () => {
  const f = fixture(async () => ({ requested: false }));
  f.clearSession();
  await f.slice.retryNow();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.toasts, []);
});
