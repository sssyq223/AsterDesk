import { describe, expect, it, vi } from "vitest";
import { PendingCommands, type CommandResult } from "./pending-commands.js";

function gate() {
  let resolve!: (value: CommandResult) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<CommandResult>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("foreground command waiting", () => {
  it("yields an already running command on user input without cancelling or rerunning it", async () => {
    const tasks = new PendingCommands();
    const work = gate();
    const execute = vi.fn(() => work.promise);
    const stop = vi.fn(async () => {});
    const wake = new AbortController();
    const signal = new AbortController();
    const started = tasks.start("one", execute, stop, signal.signal, wake.signal, () => {});
    await Promise.resolve();
    wake.abort();
    expect(await started).toMatchObject({ ok: true, content: { status: "running", taskId: "one", reason: "user_message" } });
    signal.abort(); // The old waiter's lifetime no longer owns this task.
    expect(stop).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await tasks.inspect("one", "status", new AbortController().signal)).toMatchObject({ content: { status: "running" } });
    const waiting = tasks.inspect("one", "wait", new AbortController().signal);
    work.resolve({ ok: true, content: "actual output" });
    expect(await waiting).toEqual({ ok: true, content: "actual output" });
  });

  it("does not lose input that arrived before registration or a second input during re-wait", async () => {
    const tasks = new PendingCommands();
    const work = gate();
    const wake = new AbortController();
    wake.abort();
    await expect(tasks.start("one", () => work.promise, vi.fn(), undefined, wake.signal, () => {})).resolves.toMatchObject({ content: { status: "running" } });
    const second = new AbortController();
    const waiting = tasks.inspect("one", "wait", second.signal);
    second.abort();
    await expect(waiting).resolves.toMatchObject({ content: { reason: "user_message" } });
    work.resolve({ ok: false, errorCode: "TOOL_TIMEOUT", content: "timed out" });
    await tasks.settle();
    await expect(tasks.inspect("one", "status", second.signal)).resolves.toMatchObject({ ok: false, errorCode: "TOOL_TIMEOUT" });
  });

  it("bounds re-wait and distinguishes stop acknowledgement from actual termination", async () => {
    vi.useFakeTimers();
    try {
      const tasks = new PendingCommands();
      const work = gate();
      const stop = vi.fn(async () => {});
      const wake = new AbortController();
      wake.abort();
      await tasks.start("one", () => work.promise, stop, undefined, wake.signal, () => {});
      const waiting = tasks.inspect("one", "wait", new AbortController().signal);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await waiting).toMatchObject({ content: { status: "running", reason: "still_running" } });
      const stopping = tasks.inspect("one", "stop", new AbortController().signal);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await stopping).toMatchObject({ content: { status: "stopping" } });
      tasks.abortAll();
      expect(stop).toHaveBeenCalledTimes(1);
      work.resolve({ ok: false, errorCode: "TOOL_ABORTED", content: "stopped" });
      await tasks.settle();
      expect(await tasks.inspect("one", "status", wake.signal)).toMatchObject({ errorCode: "TOOL_ABORTED" });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("keeps task handles isolated and catches background host failures", async () => {
    const tasks = new PendingCommands();
    const other = new PendingCommands();
    const work = gate();
    const wake = new AbortController();
    wake.abort();
    await tasks.start("one", () => work.promise, vi.fn(), undefined, wake.signal, () => {});
    await expect(other.inspect("one", "stop", wake.signal)).rejects.toThrow("not found");
    work.reject(new Error("host disconnected"));
    await tasks.settle();
    await expect(tasks.inspect("one", "status", wake.signal)).rejects.toThrow("host disconnected");
  });

  it("bounds running records and attributes each late mutation outcome only once", async () => {
    const tasks = new PendingCommands();
    const wake = new AbortController();
    wake.abort();
    const work = Array.from({ length: 32 }, () => gate());
    const stops = work.map(() => vi.fn(async () => {}));
    for (let i = 0; i < work.length; i++) {
      await tasks.start(String(i), () => work[i]!.promise, stops[i]!, undefined, wake.signal, () => {}, "apply_patch patch.txt");
    }
    await expect(tasks.start("overflow", vi.fn(), vi.fn(), undefined, wake.signal, () => {})).rejects.toThrow("Too many unfinished");
    expect(tasks.takeOutcomeCommand("0")).toBeUndefined();
    tasks.abortAll();
    stops.forEach(stop => expect(stop).toHaveBeenCalledTimes(1));
    for (const item of work) item.resolve({ ok: false, content: "cancelled" });
    await tasks.settle();
    expect(tasks.takeOutcomeCommand("0")).toBe("apply_patch patch.txt");
    expect(tasks.takeOutcomeCommand("0")).toBeUndefined();
    await expect(tasks.start("next", async () => ({ ok: true, content: "done" }), vi.fn(), undefined, new AbortController().signal, () => {})).resolves.toEqual({ ok: true, content: "done" });
  });

  it("new input can release a stop waiter even while the cancellation RPC is pending", async () => {
    const tasks = new PendingCommands();
    const work = gate();
    const cancellation = gate();
    const wake = new AbortController();
    wake.abort();
    await tasks.start("one", () => work.promise, () => cancellation.promise, undefined, wake.signal, () => {});
    const second = new AbortController();
    const stopping = tasks.inspect("one", "stop", second.signal);
    second.abort();
    await expect(stopping).resolves.toMatchObject({ content: { status: "stopping" } });
    cancellation.resolve({ ok: true, content: "ack" });
    work.resolve({ ok: false, content: "aborted" });
    await tasks.settle();
  });
});
