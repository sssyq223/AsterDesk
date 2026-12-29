import { describe, expect, it, vi } from "vitest";
import { SubagentScheduler } from "./subagent-scheduler.js";
import type { DelegationRecord } from "./runtime.js";

function record(id: string, status: DelegationRecord["status"], extra: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    delegationId: id,
    agentName: "explorer",
    modelId: "local-model",
    thinkingLevel: "medium",
    status,
    startedAt: 1,
    completion: Promise.resolve(),
    resolveCompletion: () => {},
    abort: () => {},
    stopRequested: false,
    turns: 0,
    toolCalls: 0,
    lastActivityAt: 1,
    startedEpoch: 0,
    reportDelivered: false,
    delegateSessionId: id,
    ...extra,
  };
}

describe("SubagentScheduler", () => {
  it("treats only settled, non-stopped, undelivered reports as unread", () => {
    const scheduler = new SubagentScheduler();
    scheduler.records.set("running", record("running", "running"));
    scheduler.records.set("done", record("done", "completed"));
    scheduler.records.set("failed", record("failed", "failed"));
    scheduler.records.set("read", record("read", "completed", { reportDelivered: true }));
    scheduler.records.set("stopped", record("stopped", "stopped", { stopRequested: true }));
    scheduler.records.set("aborted", record("aborted", "aborted"));
    expect(scheduler.unread().map((entry) => entry.delegationId)).toEqual(["done", "failed"]);
    expect(scheduler.deliverable().map((entry) => entry.delegationId)).toEqual(["done", "failed"]);
  });

  it("keeps the busy turn quiet and wakes once with a reusable token after it finishes", () => {
    const ready = vi.fn();
    const status = vi.fn();
    const scheduler = new SubagentScheduler(ready, status);
    scheduler.begin(false);
    scheduler.records.set("done", record("done", "completed"));
    scheduler.changed();
    expect(scheduler.pending()).toEqual({ ready: false, token: "" });
    expect(ready).not.toHaveBeenCalled();

    scheduler.finish();
    const pending = scheduler.pending();
    expect(pending.ready).toBe(true);
    expect(pending.token).not.toBe("");
    expect(ready).toHaveBeenCalledTimes(1);
    scheduler.changed();
    expect(scheduler.pending()).toEqual(pending);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenLastCalledWith(0, 1);
  });

  it("keeps issuing distinct receipts beyond eight automatic report turns", () => {
    const ready = vi.fn();
    const scheduler = new SubagentScheduler(ready, vi.fn());
    const tokens = new Set<string>();
    scheduler.begin(true);
    for (let i = 0; i < 12; i++) {
      const item = record(String(i), "completed");
      scheduler.records.set(item.delegationId, item);
      scheduler.changed();
      scheduler.finish();
      expect(scheduler.pending().ready).toBe(true);
      tokens.add(scheduler.pending().token);
      scheduler.begin(false);
      expect(scheduler.deliverable()).toEqual([item]);
      item.reportDelivered = true;
      scheduler.changed();
    }
    scheduler.finish();
    expect(tokens.size).toBe(12);
    expect(ready).toHaveBeenCalledTimes(12);
    expect(scheduler.pending().ready).toBe(false);
  });

  it("does not wake while paused, keeps the report, and releases it on the next user turn", () => {
    const ready = vi.fn();
    const scheduler = new SubagentScheduler(ready);
    scheduler.begin(true);
    scheduler.pause();
    scheduler.finish();
    scheduler.records.set("done", record("done", "completed"));
    scheduler.changed();
    expect(scheduler.pending()).toEqual({ ready: false, token: "" });
    expect(scheduler.deliverable()).toEqual([]);
    expect(scheduler.unread()).toHaveLength(1);
    expect(ready).not.toHaveBeenCalled();

    scheduler.begin(false);
    expect(scheduler.pending().ready).toBe(false);
    scheduler.finish();
    expect(scheduler.deliverable()).toEqual([]);
    expect(scheduler.pending().ready).toBe(false);
    expect(ready).not.toHaveBeenCalled();

    scheduler.begin(true);
    expect(scheduler.deliverable()).toHaveLength(1);
    scheduler.finish();
    expect(scheduler.pending().ready).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);

    scheduler.begin(true);
    scheduler.records.get("done")!.reportDelivered = true;
    scheduler.changed();
    expect(scheduler.pending()).toEqual({ ready: false, token: "" });
    scheduler.finish();
    expect(scheduler.pending()).toEqual({ ready: false, token: "" });
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("replaces the token when a wake is cancelled by a stop and another report arrives later", () => {
    const scheduler = new SubagentScheduler();
    scheduler.records.set("one", record("one", "completed"));
    scheduler.finish();
    const first = scheduler.pending();
    expect(first.ready).toBe(true);

    scheduler.begin(false);
    scheduler.pause();
    scheduler.finish();
    expect(scheduler.pending()).toEqual({ ready: false, token: "" });

    scheduler.begin(true);
    scheduler.records.set("two", record("two", "completed"));
    scheduler.finish();
    const second = scheduler.pending();
    expect(second.ready).toBe(true);
    expect(second.token).not.toBe(first.token);
  });
});
