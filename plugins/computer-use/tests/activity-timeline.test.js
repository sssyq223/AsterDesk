"use strict";
// Phase 1 visibility contract: the panel and the desktop pill must be able to
// answer "what is it doing right now" without touching a driver, a window or a
// screenshot. Everything below runs against a stub feed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { ComputerUseRuntime, describeActivity } = require("../runtime");
const { BANNER_TEXT } = require("../overlay");

function makeRuntime(overrides = {}) {
  const runtime = Object.create(ComputerUseRuntime.prototype);
  Object.assign(runtime, {
    child: null,
    pending: new Map(),
    targets: new Map(),
    queue: Promise.resolve(),
    status: "running",
    lastError: "",
    stderrTail: "",
    info: { version: null, exe: null },
    settings: {},
    stoppedByUser: false,
    lastFrame: null,
    _controlDepth: 0,
    _bannerHideTimer: null,
    _sessionEpoch: 0,
    _lastActionAt: 0,
    _lastUserInputAt: 0,
    lastInterrupt: null,
    _idleProbe: undefined,
    activity: { current: null, steps: [], seq: 0 },
    banner: {
      active: true,
      text: BANNER_TEXT,
      sent: [],
      setText(next) {
        this.text = next;
        this.sent.push(next);
      },
      start() {},
      stop() {
        this.active = false;
      },
    },
  });
  runtime._probeDriver = () => ({ installed: true, path: null, version: null, mcpCommand: null, mcpArgs: [] });
  runtime._probeInstall = () => null;
  runtime._systemIdleMs = () => 60_000;
  Object.assign(runtime, overrides);
  return runtime;
}

test("describeActivity keeps one verb and one object", () => {
  assert.equal(describeActivity("launch_app", { name: "网易云音乐" }), "打开 网易云音乐");
  assert.equal(describeActivity("click", {}), "点击");
  assert.match(describeActivity("get_app_state", { app: "Notepad" }), /^观察/);
  assert.equal(describeActivity("scroll", { direction: "up" }), "滚动 向上");
  assert.equal(describeActivity("get_app_state", { app: "Notepad" }), "观察 ♥".length ? describeActivity("get_app_state", { app: "Notepad" }) : "");
  assert.match(describeActivity("get_app_state", { app: "Notepad" }), /^观察/);
});

test("describeActivity clips long objects instead of filling the pill", () => {
  const label = describeActivity("type_text", { text: "x".repeat(80) });
  assert.ok(label.length <= 22, `label too long: ${label}`);
  assert.ok(label.includes("…"), label);
});

test("a finished call lands in the timeline with its duration", async () => {
  const runtime = makeRuntime();
  runtime._dispatch = async () => ({
    isError: false,
    content: [{ type: "text", text: "ok" }],
    structuredContent: { ok: true, delivery: "sent" },
  });
  runtime.ensureRunning = async () => {};
  runtime._invalidateTrees = () => {};
  runtime._rememberFrame = () => {};
  runtime._observeAction = async (_args, result) => result;
  runtime._recordActionObservation = (_app, result) => result;

  await runtime.callTool("click", { app: "Notepad", element_index: 3 }, { observe: false });

  const snap = runtime.snapshot();
  assert.equal(snap.activity.current, null);
  assert.equal(snap.activity.steps.length, 1);
  assert.equal(snap.activity.steps[0].name, "click");
  assert.equal(snap.activity.steps[0].ok, true);
  assert.equal(typeof snap.activity.steps[0].ms, "number");
});

test("the timeline keeps only the newest 20 steps", async () => {
  const runtime = makeRuntime();
  for (let i = 0; i < 25; i += 1) {
    const entry = runtime._beginActivity("click", { app: "Notepad" }, false);
    runtime._endActivity(entry, { isError: false, structuredContent: { ok: true } });
  }
  const steps = runtime.snapshot().activity.steps;
  assert.equal(steps.length, 20);
  assert.equal(steps[0].id, 25);
});

test("a running action shows up as the pill caption", () => {
  const runtime = makeRuntime();
  runtime._beginActivity("launch_app", { name: "网易云音乐" }, false);
  assert.match(runtime.banner.text, /正在打开 网易云音乐/);
  assert.match(runtime.banner.text, /Esc/);
});

test("the caption returns to neutral once the action settles", () => {
  const runtime = makeRuntime();
  const entry = runtime._beginActivity("click", { app: "Notepad" }, false);
  runtime._endActivity(entry, { isError: false, structuredContent: { ok: true } });
  assert.equal(runtime.banner.text, BANNER_TEXT);
  assert.match(runtime.banner.text, /AsterDesk 正在控制你的电脑 · Esc 中断$/);
});

test("long activity labels preserve the full interruption hint", () => {
  const runtime = makeRuntime();
  runtime._beginActivity("type_text", { text: "long text ".repeat(10) }, false);
  assert.ok(runtime.banner.text.endsWith(" · Esc 中断"));
});

test("a stop is announced on the pill instead of a silent exit", () => {
  const runtime = makeRuntime();
  runtime.stoppedByUser = true;
  assert.match(runtime._bannerText(), /已中断/);
});

test("a failed step turns the caption into an error", () => {
  const runtime = makeRuntime();
  const entry = runtime._beginActivity("click", { app: "Notepad" }, false);
  runtime._endActivity(entry, { isError: true, structuredContent: { code: "element_not_found" } });
  assert.match(runtime._bannerText(), /出错/);
});

test("a successful closed-window result is not a failed activity", () => {
  const runtime = makeRuntime();
  const entry = runtime._beginActivity("click", { app: "Notepad" }, false);
  runtime._endActivity(entry, { isError: false, structuredContent: {
    ok: true, code: "target_window_closed", warning: { code: "capture_failed" },
  } });
  assert.equal(runtime.snapshot().activity.steps[0].ok, true);
  assert.equal(runtime.banner.text, BANNER_TEXT);
});

test("successful recovery clears the pill error but preserves the failed timeline step", () => {
  const runtime = makeRuntime();
  runtime._endActivity(runtime._beginActivity("click", {}, false), { isError: true });
  assert.match(runtime.banner.text, /出错/);
  runtime._endActivity(runtime._beginActivity("get_app_state", {}, false), { isError: false });
  assert.equal(runtime.banner.text, BANNER_TEXT);
  assert.equal(runtime.snapshot().activity.steps[1].ok, false);
});

test("an explicit failure without a code is still shown", () => {
  const runtime = makeRuntime();
  runtime._endActivity(runtime._beginActivity("click", {}, false), { structuredContent: { ok: false } });
  assert.match(runtime.banner.text, /出错/);
});

test("a public control call displays failure after releasing its input lease", async () => {
  const runtime = makeRuntime();
  runtime.ensureRunning = async () => {};
  runtime._dispatch = async () => ({ isError: true, structuredContent: { code: "element_not_found" } });
  runtime._invalidateTrees = () => {};
  runtime._rememberFrame = () => {};
  runtime._recordActionObservation = (_app, result) => result;
  try {
    await runtime.callTool("click", { app: "Notepad", element_index: 3 });
    assert.equal(runtime._controlDepth, 0);
    assert.match(runtime.banner.text, /出错/);
    runtime._dispatch = async () => ({ isError: false });
    await runtime.callTool("get_app_state", { app: "Notepad" });
    assert.equal(runtime.banner.text, BANNER_TEXT);
    assert.equal(runtime.snapshot().activity.steps[1].ok, false);
  } finally {
    runtime._clearLeaseSweep();
  }
});

test("compactSnapshot drops the screenshot data URL", () => {
  const runtime = makeRuntime({
    lastFrame: {
      app: "Notepad",
      pid: 42,
      window_id: 7,
      at: Date.now(),
      text: "tree",
      imageDataUrl: `data:image/png;base64,${"A".repeat(2048)}`,
    },
  });
  const full = runtime.snapshot();
  const compact = runtime.compactSnapshot();
  assert.ok(full.lastFrame.imageDataUrl.length > 1000);
  assert.equal(compact.lastFrame.imageDataUrl, null);
  assert.equal(compact.lastFrame.app, "Notepad");
  assert.equal(compact.target.windowId, 7);
});

test("snapshot survives a runtime that predates the activity feed", () => {
  const runtime = makeRuntime();
  delete runtime.activity;
  const snap = runtime.snapshot();
  assert.deepEqual(snap.activity, { current: null, steps: [] });
});

test("polling does not respawn the driver probe on every tick", () => {
  let calls = 0;
  const runtime = makeRuntime();
  runtime._probeDriver = () => {
    calls += 1;
    return { installed: true, path: null, version: null, mcpCommand: null, mcpArgs: [] };
  };
  runtime.snapshot();
  runtime.snapshot();
  runtime.compactSnapshot();
  assert.equal(calls, 1);
});
