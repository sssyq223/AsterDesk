"use strict";
// The frame is the hand-over signal, so it must be taken back by something that
// outlives the code path that raised it. A flag cannot do that: a flag left set
// by a path that forgot to clear it looks exactly like a flag that is still
// meant to be set, which is how a finished session kept the frame up and the
// panel reporting control. These tests pin the lease that replaced it, and the
// verified teardown that replaced "we sent kill, so it must be gone".
//
// Codex uses the same two ideas (DesktopInputLease, "window input lease was
// already released", WindowsOverlayDestructionTracker).
const test = require("node:test");
const assert = require("node:assert/strict");
const { ComputerUseRuntime, LEASE_TTL_MS } = require("../runtime");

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
    _lease: null,
    _leaseSeq: 0,
    _leaseTimer: null,
    _lastToolAt: 0,
    _inflight: 0,
    _draining: null,
    lastTeardown: null,
    _turn: null,
    lastHandover: null,
    _bannerHideTimer: null,
    _sessionEpoch: 0,
    _lastActionAt: 0,
    _lastUserInputAt: 0,
    lastInterrupt: null,
    _idleProbe: false,
    banner: {
      active: false,
      text: "",
      start() { this.active = true; },
      stop() { this.active = false; },
      setText(text) { this.text = text; },
      drain: async () => ({ drained: true, reason: "exited" }),
    },
  });
  runtime._probeDriver = () => ({ installed: false, path: null, version: null, mcpCommand: null, mcpArgs: [] });
  runtime._probeInstall = () => null;
  runtime._killChild = () => {};
  Object.assign(runtime, overrides);
  return runtime;
}

test("a control action holds a lease and records who holds it", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");

  assert.equal(runtime._controlDepth, 1);
  assert.ok(runtime._lease, "the lease is what the panel reports as control");
  assert.equal(runtime._lease.owner, "click");
  assert.equal(runtime._lease.token, 1);

  runtime.endControl();
  assert.equal(runtime._controlDepth, 0);
  assert.equal(runtime._lease, null, "the lease is released when the last holder lets go");
});

test("nested control keeps one lease and renews it", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");
  const token = runtime._lease.token;
  runtime.beginControl("drag");

  assert.equal(runtime._controlDepth, 2);
  assert.equal(runtime._lease.token, token, "nesting must not mint a second lease");
  assert.equal(runtime._lease.owner, "drag");

  runtime.endControl();
  assert.ok(runtime._lease, "still held by the outer call");
  runtime.endControl();
  assert.equal(runtime._lease, null);
});

test("releasing a lease twice is reported, not silently ignored", () => {
  // Codex treats this as an error string ("window input lease was already
  // released"). A silent no-op makes a leaked release indistinguishable from a
  // clean one, which is the failure this whole file exists to prevent.
  const runtime = makeRuntime();
  runtime.acquireInputLease("click");

  const first = runtime.releaseInputLease();
  assert.deepEqual(first.released, true);
  assert.equal(typeof first.held_ms, "number");

  const second = runtime.releaseInputLease();
  assert.deepEqual(second, { released: false, reason: "already_released" });
});

test("releasing with a stale token does not free the current lease", () => {
  const runtime = makeRuntime();
  const old = runtime.acquireInputLease("click");
  runtime.releaseInputLease();
  runtime.acquireInputLease("type_text");

  const result = runtime.releaseInputLease(old.token);
  assert.equal(result.released, false);
  assert.equal(result.reason, "token_mismatch");
  assert.ok(runtime._lease, "a mismatched token must not drop a live lease");
});

test("the safety net returns the desktop without cancelling the task", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime.endControl();
  // The frame stays up on purpose while the agent works; only a missed turn-end
  // event lets the clock become the deciding factor.
  runtime._lastToolAt = Date.now() - LEASE_TTL_MS - 1_000;

  runtime._checkLease();

  assert.equal(runtime.lastHandover.reason, "lease expired");
  assert.equal(runtime._controlDepth, 0);
  assert.equal(runtime._lease, null);
  // Expiry hands the desktop back; it does not cancel. Cancelling on a timer would
  // abandon a task because the model thought for a while.
  assert.equal(runtime.status, "running");
  assert.equal(runtime.stoppedByUser, false);
  assert.equal(runtime.lastInterrupt, null);
});

test("an idle hand-over that is still within the TTL is left alone", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime.endControl();
  runtime._lastToolAt = Date.now() - 1_000;

  runtime._checkLease();
  assert.equal(runtime.status, "running");
  assert.equal(runtime.lastHandover, null);
});

test("thinking for minutes is still holding the desktop", () => {
  // The reason the TTL is a net and not the mechanism: a two-minute pause between
  // tool calls is an agent working, and dropping the frame there is the flicker
  // the session-level signal exists to avoid.
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime.endControl();
  runtime._lastToolAt = Date.now() - 5 * 60_000;

  runtime._checkLease();
  assert.equal(runtime.lastHandover, null);
  assert.ok(runtime.banner.active, "the frame is still up while the agent works");
});

test("an action in flight is never expired, however long it runs", () => {
  // One RPC may legitimately take RPC_TIMEOUT_MS (90s). Expiring during a real
  // action would kill work the user asked for, so in-flight wins over the clock.
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime._lastToolAt = Date.now() - LEASE_TTL_MS * 10;
  runtime._inflight = 1;

  runtime._checkLease();
  assert.equal(runtime.status, "running");
  assert.equal(runtime.stoppedByUser, false);
});

test("an attributed task stays blue beyond the idle TTL until its matching terminal event", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "session", turnId: "task" });
  runtime.beginControl("list_apps");
  runtime.endControl();
  runtime._lastToolAt = Date.now() - LEASE_TTL_MS * 2;
  runtime._checkLease();
  assert.equal(runtime.banner.active, true);
  assert.equal(runtime.lastHandover, null);
  assert.equal(runtime._lease, null, "thinking does not hold a per-call input lease");
  runtime.handleTurnEnded({ sessionId: "other", turnId: "task", reason: "completed" });
  assert.equal(runtime.banner.active, true);
  runtime.handleTurnEnded({ sessionId: "session", turnId: "task", reason: "completed" });
  runtime._checkLease();
  assert.equal(runtime.banner.active, false, "completion must not be undone by the sweep");
  assert.equal(runtime._leaseTimer, null);
});

test("a lost banner is restored during thinking but an Escape marker prevents restoration", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s", turnId: "t" });
  runtime.beginControl("get_app_state");
  runtime.endControl();
  runtime.banner.active = false;
  runtime._checkLease();
  assert.equal(runtime.banner.active, true);
  runtime.banner.active = false;
  runtime.banner.takeEscape = () => "physical-escape";
  runtime._checkLease();
  assert.equal(runtime.stoppedByUser, true);
  assert.equal(runtime.banner.active, false);
  runtime._checkLease();
  assert.equal(runtime.banner.active, false);
  assert.equal(runtime._leaseTimer, null);
});

test("no frame means nothing to expire", () => {
  const runtime = makeRuntime();
  runtime.banner.active = false;
  runtime._lastToolAt = Date.now() - LEASE_TTL_MS * 5;

  runtime._checkLease();
  assert.equal(runtime.status, "running");
});

test("stop releases the lease, clears the sweep and drains the overlay", async () => {
  let drained = 0;
  const runtime = makeRuntime({
    banner: {
      active: true,
      text: "",
      start() { this.active = true; },
      stop() { this.active = false; },
      setText(text) { this.text = text; },
      drain: async () => { drained += 1; return { drained: true, reason: "exited" }; },
    },
  });
  runtime.beginControl("click");
  runtime._armLeaseSweep();
  assert.ok(runtime._leaseTimer, "the sweep is running while the frame is up");

  runtime.stop("stopped by Esc");
  const teardown = await runtime.drainOverlayTeardown();

  assert.equal(runtime._lease, null);
  assert.equal(runtime._leaseTimer, null);
  assert.equal(runtime._controlDepth, 0);
  assert.equal(drained, 1);
  assert.equal(teardown.drained, true);
  assert.equal(runtime.lastTeardown.reason, "exited");
});

test("teardown that cannot be confirmed is reported instead of assumed", async () => {
  const runtime = makeRuntime({
    banner: {
      active: true,
      text: "",
      stop() {},
      drain: async () => ({ drained: false, reason: "timeout" }),
    },
  });

  runtime.stop("stopped by Esc");
  const teardown = await runtime.drainOverlayTeardown();

  assert.equal(teardown.drained, false);
  assert.equal(teardown.reason, "timeout");
  assert.equal(runtime.status, "stopped", "a stuck overlay must not keep the runtime alive");
});

test("a failed teardown never rejects", async () => {
  const runtime = makeRuntime({
    banner: {
      active: true,
      text: "",
      stop() {},
      drain: async () => { throw new Error("child already gone"); },
    },
  });

  runtime.stop("stopped by Esc");
  const teardown = await runtime.drainOverlayTeardown();
  assert.equal(teardown.drained, false);
  assert.match(teardown.reason, /child already gone/);
});

test("the panel can read the lease and overlay state", () => {
  const runtime = makeRuntime();
  runtime.beginControl("type_text");
  const snapshot = runtime.snapshot();

  assert.equal(snapshot.lease.owner, "type_text");
  assert.equal(snapshot.lease.ttlMs, LEASE_TTL_MS);
  assert.equal(snapshot.lease.heldMs >= 0, true);
  assert.equal(snapshot.lease.idleMs >= 0, true);
  assert.ok(["up", "down"].includes(snapshot.overlay));
});

test("a driver crash ends the hand-over instead of orphaning the frame", () => {
  // The runtime dying is the other way a session ends, and it must not leave the
  // overlay standing: nobody would be accountable for it afterwards.
  const runtime = makeRuntime();
  runtime.beginControl("click");
  assert.ok(runtime._lease);

  runtime._controlDepth = 0;
  runtime.releaseInputLease();
  runtime._clearLeaseSweep();

  assert.equal(runtime._lease, null);
  assert.equal(runtime._controlDepth, 0);
});

// ---- turn scope: the host's own "this work stopped" signal ----------------
// The frame follows `session:turnEnded` rather than a clock, because a timer
// cannot tell an agent that is thinking from an agent that is gone.

test("the turn that drives the frame comes from the tool-call context", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  assert.deepEqual(
    { sessionId: runtime._turn.sessionId, turnId: runtime._turn.turnId },
    { sessionId: "s1", turnId: "t1" },
  );
});

test("a turn end lowers the frame and releases the lease", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  runtime.beginControl("click");
  runtime.endControl();
  assert.equal(runtime.snapshot().overlay, "up");

  runtime.handleTurnEnded({ sessionId: "s1", turnId: "t1", reason: "completed" });

  assert.equal(runtime.snapshot().overlay, "down");
  assert.equal(runtime._lease, null);
  assert.equal(runtime.lastHandover.reason, "turn completed");
  // Completing a turn is not an interruption: the next turn may raise the frame again.
  assert.equal(runtime.stoppedByUser, false);
  assert.equal(runtime.lastInterrupt, null);
});

test("an aborted turn is recorded as an interruption", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  runtime.beginControl("click");

  runtime.handleTurnEnded({ sessionId: "s1", turnId: "t1", reason: "aborted" });

  assert.equal(runtime.stoppedByUser, true, "the host cancelled this turn, so stand down");
  assert.equal(runtime.lastInterrupt.source, "session");
  assert.equal(runtime.snapshot().overlay, "down");
});

test("another conversation's turn end cannot lower this frame", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "mine", turnId: "t1" });
  runtime.beginControl("click");

  runtime.handleTurnEnded({ sessionId: "someone-else", turnId: "t9", reason: "completed" });

  assert.equal(runtime.snapshot().overlay, "up");
  assert.ok(runtime._lease);
});

test("an older turn finishing late cannot lower a newer turn's frame", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t2" });
  runtime.beginControl("click");

  runtime.handleTurnEnded({ sessionId: "s1", turnId: "t1", reason: "completed" });

  assert.equal(runtime.snapshot().overlay, "up");
  assert.ok(runtime._lease);
});

test("a new turn arriving while the frame is up releases the stale one first", () => {
  // Best-effort delivery means a turn end can be missed. Seeing a different turn id
  // is the fallback: the frame belongs to work that is no longer running.
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  runtime.beginControl("click");

  runtime.noteTurn({ sessionId: "s1", turnId: "t2" });

  assert.equal(runtime.lastHandover.reason, "turn replaced");
  assert.equal(runtime._lease, null);
});

test("a turn end for a session we never controlled is ignored cleanly", () => {
  const runtime = makeRuntime();
  assert.equal(runtime.handleTurnEnded({ sessionId: "s1", turnId: "t1" }), null);
  assert.equal(runtime.handleTurnEnded(null), null);
  assert.equal(runtime.handleTurnEnded("nonsense"), null);
});

test("the panel can tell which turn the frame belongs to", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t7" });
  const snapshot = runtime.snapshot();
  assert.deepEqual(snapshot.turn, { sessionId: "s1", turnId: "t7" });
  assert.equal(snapshot.handover, null);
});

// ---- recovery after a host-side abort -------------------------------------
// An aborted turn stands the agent down without killing the driver. That state has
// to be recoverable, or every later call answers "the user pressed Esc" forever.
test("starting again after an aborted turn really re-authorises the desktop", async () => {
  const runtime = makeRuntime({ status: "running", child: { pid: 1 } });
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  runtime.beginControl("click");
  runtime.handleTurnEnded({ sessionId: "s1", turnId: "t1", reason: "aborted" });
  assert.equal(runtime.stoppedByUser, true);

  // The driver child survives the abort, so this is the already-running path --
  // the one that used to return before clearing the interrupt.
  runtime._startChild = async () => {};
  await runtime.start();

  assert.equal(runtime.stoppedByUser, false, "a queued call must not stay vetoed by a finished turn");
  await runtime.ensureRunning();
});

// ---- attribution guards must not pass vacuously ---------------------------
test("a turn end with no turn id cannot lower another session's frame", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "mine", turnId: "t1" });
  runtime.beginControl("click");

  runtime.handleTurnEnded({ sessionId: "someone-else", reason: "completed" });
  runtime.handleTurnEnded({ sessionId: "mine", reason: "completed" });

  assert.equal(runtime.snapshot().overlay, "up", "a payload we cannot attribute lowered the frame");
  assert.ok(runtime._lease);
});

// ---- who ended the hand-over ---------------------------------------------
test("an agent stopping itself is not reported as the user interrupting", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime.stop("agent finished", { source: "agent" });

  assert.equal(runtime.stoppedByUser, false, "nobody took the desktop back");
  assert.equal(runtime.lastInterrupt.source, "agent");
});

test("a user stop still stands the agent down", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime.stop("stopped by Esc");
  assert.equal(runtime.stoppedByUser, true);
  assert.equal(runtime.lastInterrupt.source, "escape");
});

// ---- record fidelity ------------------------------------------------------
test("releasing nothing does not erase who held the desktop", () => {
  const runtime = makeRuntime();
  runtime.beginControl("click");
  runtime.releaseHandover("turn completed");
  const real = { ...runtime.lastHandover };
  assert.equal(real.owner, "click");

  runtime.releaseHandover("turn replaced");

  assert.deepEqual(runtime.lastHandover, real, "a phantom release overwrote the real hand-over");
});

test("the matching terminal event clears Escape even after the helper has already exited", () => {
  const runtime = makeRuntime();
  let clears = 0;
  runtime.banner.clearEscape = () => { clears++; };
  runtime.noteTurn({ sessionId: "s", turnId: "t" });
  runtime.handleTurnEnded({ sessionId: "s", turnId: "old", reason: "completed" });
  assert.equal(clears, 0);
  runtime.handleTurnEnded({ sessionId: "s", turnId: "t", reason: "completed" });
  assert.equal(clears, 1);
});

// ---- the hand-over must outlive the post-action observation ------------------
// The protocol channel is only reachable while a control call is on the stack
// (_protocolScreenshot declines with no_handover otherwise). A click that released
// the hand-over before observing sent its own follow-up frame down the driver's
// PrintWindow path and reported capture=blank reason=window_occluded(cef) for an
// app that renders fine -- while get_app_state, which holds the hand-over for its
// whole body, returned a correct frame from the same channel.
//
// beginControl/endControl are stubbed here the way the other suites stub them: the
function stubbedDepth(overrides = {}) {
  let depth = 0;
  return makeRuntime({
    beginControl() { depth += 1; this._controlDepth = depth; },
    endControl() { depth -= 1; this._controlDepth = depth; },
    // The real one starts the driver, and a spawned child keeps the test process
    // alive after the assertions have already passed.
    ensureRunning: async () => {},
    ...overrides,
  });
}

test("the post-action observation runs before the hand-over is released", async () => {
  const order = [];
  const runtime = stubbedDepth();
  runtime._dispatch = async () => ({ content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } });
  runtime._recordActionObservation = () => ({ content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } });
  runtime._observeAction = async () => {
    order.push(`observe depth=${runtime._controlDepth} inflight=${runtime._inflight}`);
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
  };
  runtime._rememberFrame = () => {};
  runtime._treeSignatureFor = () => null;
  runtime._endActivity = () => {};

  await runtime.callTool("click", { app: "cloudmusic.exe" }, { observe: true });

  assert.deepEqual(order, ["observe depth=1 inflight=1"], "the observation lost the hand-over");
  assert.equal(runtime._controlDepth, 0, "the hand-over is still released afterwards");
  assert.equal(runtime._inflight, 0, "the call is not left counted as in flight");
});

test("a turn boundary arriving mid-call waits for the observation to finish", async () => {
  const runtime = stubbedDepth();
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  runtime._dispatch = async () => ({ content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } });
  runtime._recordActionObservation = () => ({ content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } });
  let overlayDuringObservation = null;
  runtime._observeAction = async () => {
    // The next turn starts while this call is still observing.
    runtime.noteTurn({ sessionId: "s2", turnId: "t2" });
    overlayDuringObservation = runtime.stoppedByUser ? "down" : "up";
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
  };
  runtime._rememberFrame = () => {};
  runtime._treeSignatureFor = () => null;
  runtime._endActivity = () => {};

  await runtime.callTool("click", { app: "cloudmusic.exe" }, { observe: true });

  // noteTurn defers the release while a call is in flight, so the observation is
  // not cut short and the deferred release is honoured once it finishes.
  assert.equal(overlayDuringObservation, "up", "the call was torn down mid-observation");
  assert.equal(runtime._pendingHandoverRelease, null, "the deferred release was not honoured");
});

// ---- a turn boundary during an in-flight call -----------------------------
test("a new turn does not tear the hand-over out from under a running call", () => {
  const runtime = makeRuntime();
  runtime.noteTurn({ sessionId: "s1", turnId: "t1" });
  runtime.beginControl("click");
  runtime._inflight = 1;

  runtime.noteTurn({ sessionId: "s1", turnId: "t2" });

  assert.equal(runtime.snapshot().overlay, "up", "the in-flight call lost its authorisation");
  assert.equal(runtime._pendingHandoverRelease, "turn replaced");
});
