import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  receive: undefined as undefined | ((line: string) => Promise<void>),
  history: vi.fn(),
  compact: vi.fn(),
  abort: vi.fn(),
  dispose: vi.fn(),
  idle: true,
}));
vi.mock("./memory-diagnostics.js", () => ({ startMemoryDiagnostics: () => () => {} }));
vi.mock("@asterdesk/shared", async (original) => ({
  ...await original<typeof import("@asterdesk/shared")>(),
  readNdjsonLines: (_input: unknown, receive: (line: string) => Promise<void>) => { harness.receive = receive; },
}));
vi.mock("./parent-host-proxy.js", () => ({ ParentHostProxy: class {
  handleParentMessage() { return false; }
  forSession() { return { call: harness.history }; }
} }));
vi.mock("./runtime.js", () => ({ DesktopAgentRuntime: class {
  getStatus() { return { isRunning: false }; }
  matches() { return true; }
  setCompactionSettings() {}
  setMode() {}
  loadTrustedExtensions() { return Promise.resolve(); }
  compactManually() { return harness.compact(); }
  abort() { return harness.abort(); }
  dispose() { return harness.dispose(); }
  waitForSettlement() { return Promise.resolve(); }
  canHibernate() { return harness.idle; }
} }));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
afterEach(() => { vi.restoreAllMocks(); });

describe("sidecar lifecycle admission", () => {
  it.each(["agent.abort", "agent.disposeSession"])("%s waits for restore but can cancel long compaction", async (method) => {
    const beforeExit = process.listeners("exit");
    const beforeRejection = process.listeners("unhandledRejection");
    const beforeStdinEnd = process.stdin.listeners("end");
    vi.resetModules();
    const writes: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const history = deferred<unknown>();
    const historyStarted = deferred<void>();
    const compaction = deferred<void>();
    const compactStarted = deferred<void>();
    harness.history.mockImplementation(() => { historyStarted.resolve(); return history.promise; });
    harness.compact.mockImplementation(() => { compactStarted.resolve(); return compaction.promise; });
    harness.abort.mockReset().mockResolvedValue(undefined);
    harness.dispose.mockReset().mockResolvedValue(undefined);
    await import("./sidecar.js");
    const request = (id: string, method: string, extra = {}) => harness.receive!(JSON.stringify({ id, method, params: { sessionId: "A", ...extra } }));
    try {
      const compact = request("compact", "agent.compact", {
        provider: { id: "fixture", modelId: "fixture", authKind: "none" },
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      });
      await historyStarted.promise;
      const cancel = request("cancel", method);
      await request("release-before", "sidecar.releaseIdleSession");
      expect(writes.some((s) => s.includes('"released":false'))).toBe(true);
      expect(harness.abort).not.toHaveBeenCalled();
      expect(harness.dispose).not.toHaveBeenCalled();
      history.resolve({ session: { messages: [] } });
      await compactStarted.promise;
      // Cancellation must finish while compaction remains unresolved.
      await cancel;
      expect(method === "agent.abort" ? harness.abort : harness.dispose).toHaveBeenCalledOnce();
      expect(writes.some((s) => s.includes('"id":"compact"'))).toBe(false);
      compaction.resolve();
      await compact;
      await request("release-after", "sidecar.releaseIdleSession");
      expect(writes.some((s) => s.includes('"id":"release-after"') && s.includes('"released":true'))).toBe(true);
    } finally {
      compaction.resolve();
      for (const listener of process.listeners("exit")) if (!beforeExit.includes(listener)) process.removeListener("exit", listener);
      for (const listener of process.listeners("unhandledRejection")) if (!beforeRejection.includes(listener)) process.removeListener("unhandledRejection", listener);
      for (const listener of process.stdin.listeners("end")) if (!beforeStdinEnd.includes(listener)) process.stdin.removeListener("end", listener as () => void);
    }
  });
});
