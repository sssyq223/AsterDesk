import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  createSessionCollaborationWatchdog,
  WATCHDOG_PERMISSION_WAIT_MS,
  WATCHDOG_STALL_SILENCE_MS,
} = await import("../electron/main/services/session-collaboration-watchdog.ts");

test("healthy long-running worker producing periodic events stays completely silent for 30 minutes", () => {
  let clock = 1_000_000;
  const alerts = [];
  const watchdog = createSessionCollaborationWatchdog({
    onAlert: (alert) => alerts.push(alert),
    now: () => clock,
    checkIntervalMs: 60_000,
  });

  watchdog.track({ sessionId: "worker-long", messageId: "msg-1", title: "30m refactor" });
  for (let minute = 1; minute <= 30; minute++) {
    clock += 60_000;
    watchdog.observeEvent({
      sessionId: "worker-long",
      event: minute % 2 === 0
        ? { type: "tool_start", toolCallId: `tc-${minute}`, toolName: "Read", args: {} }
        : { type: "message_update", deltaText: "progress" },
    });
    watchdog.evaluate();
  }
  assert.equal(alerts.length, 0);
  watchdog.dispose();
});

test("single serial worker silent past stall threshold emits one stalled alert with tool context and stops after completion", () => {
  let clock = 10_000;
  const alerts = [];
  const watchdog = createSessionCollaborationWatchdog({
    onAlert: (alert) => alerts.push(alert),
    now: () => clock,
    checkIntervalMs: 60_000,
  });

  watchdog.track({ sessionId: "worker-sleep", messageId: "msg-sleep", title: "Run sleep 30" });
  clock += 5_000;
  watchdog.observeEvent({
    sessionId: "worker-sleep",
    event: { type: "tool_start", toolCallId: "tc-1", toolName: "Bash" },
  });

  // Below threshold: no alert.
  clock += WATCHDOG_STALL_SILENCE_MS - 1_000;
  watchdog.evaluate();
  assert.equal(alerts.length, 0);

  // Reaches stall threshold: fires once with toolName="Bash".
  clock += 1_000;
  watchdog.evaluate();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "stalled");
  assert.equal(alerts[0].sessionId, "worker-sleep");
  assert.equal(alerts[0].toolName, "Bash");
  assert.equal(alerts[0].silentMs, WATCHDOG_STALL_SILENCE_MS);

  // Repeated ticks while still silent do not spam.
  clock += 60_000;
  watchdog.evaluate();
  assert.equal(alerts.length, 1);

  // Completion untracks immediately.
  watchdog.observeEvent({
    sessionId: "worker-sleep",
    event: { type: "turn_end" },
  });
  assert.equal(watchdog.size(), 0);
  watchdog.dispose();
});

test("prolonged permission wait alerts once without also firing stall, and resets when resolved", () => {
  let clock = 50_000;
  const alerts = [];
  const watchdog = createSessionCollaborationWatchdog({
    onAlert: (alert) => alerts.push(alert),
    now: () => clock,
    checkIntervalMs: 60_000,
  });

  watchdog.track({ sessionId: "worker-perm", messageId: "msg-perm", title: "Inspect MoldPilot" });
  watchdog.observeEvent({
    sessionId: "worker-perm",
    event: { type: "tool_permission_request", request: { toolName: "Read" } },
  });

  clock += WATCHDOG_PERMISSION_WAIT_MS;
  watchdog.evaluate();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "waiting_permission");
  assert.equal(alerts[0].toolName, "Read");

  // Staying on permission wait past stall threshold does not fire a duplicate stalled alert.
  clock += WATCHDOG_STALL_SILENCE_MS;
  watchdog.evaluate();
  assert.equal(alerts.length, 1);

  // Resuming tool activity after approval clears permission wait cleanly.
  watchdog.observeEvent({
    sessionId: "worker-perm",
    event: { type: "tool_end", toolCallId: "tc-1", result: "ok" },
  });
  clock += 10_000;
  watchdog.evaluate();
  assert.equal(alerts.length, 1);

  watchdog.untrack("worker-perm");
  assert.equal(watchdog.size(), 0);
  watchdog.dispose();
});
