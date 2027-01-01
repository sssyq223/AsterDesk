import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  receive: undefined as undefined | ((line: string) => Promise<void>),
  history: vi.fn(),
  compact: vi.fn(),
  predict: vi.fn(),
  abort: vi.fn(),
  dispose: vi.fn(),
  idle: true,
}));
vi.mock("./memory-diagnostics.js", () => ({ startMemoryDiagnostics: () => () => {} }));
// These desktop-session tests must not load the unrelated native Pi SDK graph.
vi.mock("./native-pi-session.js", () => ({
  NATIVE_PI_SESSION_PREFIX: "native-pi:",
  nativePiService: () => { throw new Error("Unexpected native Pi session access"); },
}));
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
  predictNextMessage(turnId: string, prompt?: string) { return harness.predict(turnId, prompt); }
  abort() { return harness.abort(); }
  dispose(options?: unknown) { return harness.dispose(options); }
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
  let beforeExit = process.listeners("exit");
  let beforeRejection = process.listeners("unhandledRejection");
  let beforeStdinEnd = process.stdin.listeners("end");
  let writes: string[] = [];
  let registerSessionResourceCleanup: (typeof import("@earendil-works/pi-ai"))["registerSessionResourceCleanup"];

  beforeEach(async () => {
    beforeExit = process.listeners("exit");
    beforeRejection = process.listeners("unhandledRejection");
    beforeStdinEnd = process.stdin.listeners("end");
    vi.resetModules();
    writes = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    // Keep fresh module loading outside the request lifecycle's five-second budget.
    ({ registerSessionResourceCleanup } = await import("@earendil-works/pi-ai"));
    await import("./sidecar.js");
  });

  afterEach(() => {
    for (const listener of process.listeners("exit")) if (!beforeExit.includes(listener)) process.removeListener("exit", listener);
    for (const listener of process.listeners("unhandledRejection")) if (!beforeRejection.includes(listener)) process.removeListener("unhandledRejection", listener);
    for (const listener of process.stdin.listeners("end")) if (!beforeStdinEnd.includes(listener)) process.stdin.removeListener("end", listener as () => void);
  });
  it.each(["agent.abort", "agent.disposeSession"])("%s waits for restore but can cancel long compaction", async (method) => {
    const history = deferred<unknown>();
    const historyStarted = deferred<void>();
    const compaction = deferred<void>();
    const compactStarted = deferred<void>();
    harness.history.mockReset().mockImplementation((method: string) => {
      if (method === "session.getContext") {
        historyStarted.resolve();
        return history.promise;
      }
      if (method === "plans.abort") return Promise.resolve({ ok: true });
      throw new Error(`Unexpected host method: ${method}`);
    });
    harness.compact.mockReset().mockImplementation(() => { compactStarted.resolve(); return compaction.promise; });
    harness.abort.mockReset().mockResolvedValue(undefined);
    harness.dispose.mockReset().mockResolvedValue(undefined);
    const disposing = deferred<void>();
    const release = deferred<void>();
    if (method === "agent.disposeSession") harness.dispose.mockImplementationOnce(() => {
      disposing.resolve();
      return release.promise;
    });
    const pending: Promise<void>[] = [];
    const cleanup = vi.fn();
    const unregister = registerSessionResourceCleanup(cleanup);
    try {
      // Capture this module instance's receiver rather than a later test's hook.
      const receive = harness.receive!;
      const request = (id: string, method: string, extra = {}) => {
        const operation = receive(JSON.stringify({ id, method, params: { sessionId: "A", ...extra } }));
        pending.push(operation);
        return operation;
      };
      const reply = (id: string) => writes.map((line) => JSON.parse(line)).find((frame) => frame.id === id);
      harness.predict.mockReset().mockResolvedValue({ text: "How?" });
      await request("missing", "agent.predictNextMessage", { turnId: "turn" });
      expect(reply("missing")?.result).toEqual({ text: "" });
      expect(harness.history).not.toHaveBeenCalled();
      harness.history.mockRejectedValueOnce(Object.assign(new Error("Host response exceeds the desktop string limit"), {
        data: { errorCode: "LIMIT_EXCEEDED" },
      }));
      harness.compact.mockResolvedValueOnce(undefined);
      await request("oversized", "agent.compact", {
        provider: { id: "fixture", modelId: "fixture", authKind: "none" },
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      });
      expect(reply("oversized")?.error?.data?.errorCode).toBe("LIMIT_EXCEEDED");
      expect(harness.compact).not.toHaveBeenCalled();
      harness.history.mockClear();
      harness.compact.mockReset().mockImplementation(() => { compactStarted.resolve(); return compaction.promise; });
      const compact = request("compact", "agent.compact", {
        provider: { id: "fixture", modelId: "fixture", authKind: "none" },
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      });
      await historyStarted.promise;
      await request("starting", "agent.predictNextMessage", { turnId: "turn" });
      expect(reply("starting")?.result).toEqual({ text: "" });
      const cancel = request("cancel", method);
      await request("release-before", "sidecar.releaseIdleSession");
      expect(reply("release-before")).toEqual({ jsonrpc: "2.0", id: "release-before", result: { released: false } });
      expect(harness.abort).not.toHaveBeenCalled();
      expect(harness.dispose).not.toHaveBeenCalled();
      history.resolve({ session: { messages: [] } });
      await compactStarted.promise;
      // Cancellation must finish while compaction remains unresolved.
      if (method === "agent.disposeSession") {
        await disposing.promise;
        await request("reopen", "agent.compact");
        expect(reply("reopen")?.error.data.errorCode).toBe("AGENT_BUSY");
        release.resolve();
      }
      await cancel;
      expect(method === "agent.abort" ? harness.abort : harness.dispose).toHaveBeenCalledOnce();
      expect(reply("cancel")).toEqual({ jsonrpc: "2.0", id: "cancel", result: { ok: true } });
      expect(reply("compact")).toBeUndefined();
      expect(harness.history.mock.calls).toEqual([
        ["session.getContext", { id: "A" }],
        ...(method === "agent.abort" ? [["plans.abort", { sessionId: "A" }]] : []),
      ]);
      compaction.resolve();
      await compact;
      expect(reply("compact")).toEqual({ jsonrpc: "2.0", id: "compact", result: { accepted: true } });
      await request("invalid", "agent.predictNextMessage", { turnId: "turn", prompt: "x".repeat(8001) });
      expect(reply("invalid")?.result).toEqual({ text: "" });
      expect(harness.predict).not.toHaveBeenCalled();
      await request("predict", "agent.predictNextMessage", { turnId: "turn", prompt: "short" });
      expect(reply("predict")?.result).toEqual({ text: method === "agent.abort" ? "How?" : "" });
      if (method === "agent.abort") expect(harness.predict).toHaveBeenCalledWith("turn", "short");
      await request("release-after", "sidecar.releaseIdleSession");
      expect(reply("release-after")).toEqual({ jsonrpc: "2.0", id: "release-after", result: { released: true } });
      if (method === "agent.abort") {
        expect(harness.dispose).toHaveBeenCalledWith({ keepProviderState: true });
        expect(cleanup).not.toHaveBeenCalled();
        await request("close-idle", "agent.disposeSession");
        expect(cleanup.mock.calls).toEqual([["A"]]);
      }
    } finally {
      release.resolve();
      unregister();
      history.resolve({ session: { messages: [] } });
      compaction.resolve();
      await Promise.all(pending);
    }
  });
});
