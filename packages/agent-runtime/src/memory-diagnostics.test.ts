import { afterEach, expect, it, vi } from "vitest";
import { startMemoryDiagnostics } from "./memory-diagnostics.js";

afterEach(() => vi.useRealTimers());

it("samples only loaded sessions once a minute and stops cleanly", () => {
  vi.useFakeTimers();
  const sessions = vi.fn(() => [{ sessionId: "fixture", historyEntries: 12, canHibernate: false }]);
  const write = vi.fn();
  const stop = startMemoryDiagnostics(sessions, write);
  try {
    vi.advanceTimersByTime(59999);
    expect(sessions).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledOnce();
    const sample = JSON.parse(write.mock.calls[0][0].replace("[agent-sidecar] memory ", ""));
    expect(sample).toMatchObject({ pid: process.pid, sessions: sessions() });
    expect(sample.heapUsed).toBeGreaterThan(0);
    expect(sample.heapLimit).toBeGreaterThan(sample.heapUsed);
    sessions.mockReturnValue([]);
    vi.advanceTimersByTime(60000);
    expect(write).toHaveBeenCalledOnce();
    stop();
    sessions.mockClear();
    vi.advanceTimersByTime(120000);
    expect(sessions).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("never propagates a diagnostic collection or sink failure", () => {
  vi.useFakeTimers();
  const stop = startMemoryDiagnostics(() => [{ sessionId: "fixture" }], () => { throw new Error("closed sink"); });
  try { expect(() => vi.advanceTimersByTime(60000)).not.toThrow(); }
  finally { stop(); }
});
