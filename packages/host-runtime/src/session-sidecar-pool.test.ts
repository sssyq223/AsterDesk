import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { SessionSidecarPool, type SessionSidecarExit } from "./session-sidecar-pool.js";
import { formatSidecarExitDiagnostic, type SidecarHostLink } from "./agent-sidecar.js";
import type { ProcessExitHandler } from "./host-process.js";

type Snapshot = { pid: number; prompts: number; discovered: boolean; configuration: Record<string, unknown>; notifications: unknown[] };
const pools: SessionSidecarPool[] = [];
const pids = new Set<number>();
function fixture(command = process.execPath, args = [fileURLToPath(new URL("./fixtures/session-worker.mjs", import.meta.url))]) {
  const pool = new SessionSidecarPool({ launch: { command, args }, onStderr() {} });
  pools.push(pool);
  const notifications = new Set<(method: string, params: unknown) => void>();
  const exits = new Set<ProcessExitHandler>();
  const calls = vi.fn(async () => ({ ok: true }));
  const host: SidecarHostLink = {
    call: calls as SidecarHostLink["call"],
    onNotification(handler) { notifications.add(handler); return () => { notifications.delete(handler); }; },
    onExit(handler) { exits.add(handler); return () => { exits.delete(handler); }; },
  };
  pool.setHost(host);
  const snapshot = async (sessionId?: string) => {
    const result = await pool.call<Snapshot>("test.snapshot", sessionId ? { sessionId } : {});
    pids.add(result.pid);
    return result;
  };
  return { pool, snapshot, calls, notifications, exits, host };
}
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  pids.clear();
});

function notification(pool: SessionSidecarPool, expected: string) {
  return new Promise<void>((resolve) => {
    const off = pool.onNotification((method) => { if (method === expected) { off(); resolve(); } });
  });
}

describe("session process isolation over real stdio", () => {
  it("skips prediction when no worker owns the session", async () => {
    const { pool } = fixture();
    const request = { sessionId: "A", turnId: "one" };
    expect(await pool.call("agent.predictNextMessage", request)).toEqual({ text: "" });
  });

  it("crash A rejects only A RPCs, B continues, and a later A prompt creates a new process without replay", async () => {
    const { pool, snapshot } = fixture();
    const exits: SessionSidecarExit[] = [];
    pool.onExit((info) => exits.push(info));
    await pool.call("sidecar.configure", { dataDir: "fixture-data", networkProxy: "first" });
    const a = await snapshot("A");
    const b = await snapshot("B");
    expect(a.pid).not.toBe(b.pid);
    await pool.call("agent.prompt", { sessionId: "A" });
    const started = notification(pool, "test.pending");
    const pending = pool.call("test.hang", { sessionId: "A" });
    const rejection = expect(pending).rejects.toThrow("exited");
    await started;
    await expect(pool.call("test.crash", { sessionId: "A" })).rejects.toThrow("exited");
    await rejection;
    expect(exits).toMatchObject([{ sessionId: "A", code: 23, intentional: false }]);
    expect((await snapshot("B")).pid).toBe(b.pid);
    await pool.call("sidecar.configure", { networkProxy: "second" });
    const restored = await pool.call<Snapshot>("agent.prompt", { sessionId: "A" });
    pids.add(restored.pid);
    expect(restored.pid).not.toBe(a.pid);
    expect(restored.prompts).toBe(1);
    expect(restored.configuration).toEqual({ dataDir: "fixture-data", networkProxy: "second" });
    expect((await snapshot("B")).configuration).toEqual(restored.configuration);
  });

  it("filters host notifications and keeps reverse-RPC policy, tools, auth and bindings", async () => {
    const { pool, snapshot, notifications, calls } = fixture();
    const local = vi.fn(async () => ({ ok: true, content: "local" }));
    pool.setAssistantSessionResolver(async () => false);
    pool.setLocalTool("Local", local);
    pool.setProjectInstructionResolver(async (input) => input);
    pool.setProjectInstructionRoot("A", "bound-root");
    pool.setVendorAuthResolver(async () => ({ token: "fixture-only" }));
    pool.setVendorAuthBindings("A", [{ providerId: "provider" }]);
    pool.setTrustedExtensionBridge({ publishCommands() {}, publishDiagnostics() {}, requestUi: async () => ({ ui: true }), configureModel: async () => ({}), queuePush: async () => ({}), queuePrioritize: async () => ({}) });
    await snapshot("A"); await snapshot("B");
    for (const handler of notifications) {
      handler("permissions.request", { sessionId: "A" });
      handler("tools.progress", { sessionId: "B" });
      handler("tools.progress", { sessionId: "A" });
    }
    expect((await snapshot("A")).notifications).toEqual([{ method: "tools.progress", params: { sessionId: "A" } }]);
    const proxy = (method: string, params: Record<string, unknown>, sourceSessionId = "A") => pool.call<{ result?: unknown; error?: { code: number; data?: unknown } }>("test.proxy", { sessionId: "A", request: { method, params, sourceSessionId } });
    expect(await proxy("providers.getSecret", {})).toMatchObject({ error: { code: -32601 } });
    expect(await proxy("tools.execute", { sessionId: "B", toolName: "Local" }, "B")).toMatchObject({ error: { code: -32000 } });
    expect(await proxy("tools.execute", { sessionId: "A", toolName: "Local", mode: "plan" })).toMatchObject({ result: { errorCode: "TOOL_DISABLED_IN_PLAN" } });
    expect(local).not.toHaveBeenCalled();
    const expert = vi.fn(async () => ({ text: "private" }));
    expect(await proxy("experts.executeTool", { sessionId: "A" })).toHaveProperty("error");
    pool.setExpertToolHandler(expert);
    expect(await proxy("experts.executeTool", { sessionId: "B" })).toHaveProperty("error");
    expect(await proxy("experts.executeTool", {})).toHaveProperty("error");
    expect(await proxy("experts.approveTool", { sessionId: "A" })).toHaveProperty("error");
    expect(await proxy("experts.state.read", { sessionId: "A" })).toHaveProperty("error");
    for (const method of ["experts.beforeTurnFinish", "experts.confirmations.request"]) {
      expect(await proxy(method, { sessionId: "B" })).toHaveProperty("error");
      expect(await proxy(method, {})).toHaveProperty("error");
    }
    for (const op of ["create", "get", "resolve", "dismiss", "interrupt"]) {
      expect(await proxy(`experts.confirmations.${op}`, { sessionId: "A" })).toHaveProperty("error");
    }
    expect(expert).not.toHaveBeenCalled();
    for (const method of ["experts.beforeTurnFinish", "experts.confirmations.request"]) {
      await proxy(method, { sessionId: "A" });
      expect(expert).toHaveBeenLastCalledWith({ sessionId: "A" }, method);
    }
    expect(await proxy("experts.executeTool", { sessionId: "A" })).toMatchObject({ result: { text: "private" } });
    expect(await proxy("tools.execute", { sessionId: "A", toolName: "Local" })).toMatchObject({ result: { content: "local" } });
    expect(await proxy("project.instructions.resolve", { sessionId: "A", path: "file" })).toMatchObject({ result: { projectPath: "bound-root" } });
    expect(await proxy("provider.resolveAuth", { sessionId: "A", providerId: "other" })).toMatchObject({ error: { data: { errorCode: "PROVIDER_NOT_BOUND" } } });
    expect(await proxy("provider.resolveAuth", { sessionId: "A", providerId: "provider" })).toMatchObject({ result: { token: "fixture-only" } });
    expect(await proxy("extensions.ui.request", { sessionId: "A" })).toMatchObject({ result: { ui: true } });
    expect(calls).not.toHaveBeenCalled();
    for (const method of ["session.get", "session.getContext", "session.rename"]) {
      expect(await proxy(method, { id: "B" })).toMatchObject({ error: { data: { errorCode: "PERMISSION_DENIED" } } });
    }
    expect(await proxy("extensions.ui.request", { sessionId: "A", request: { sessionId: "B" } })).toMatchObject({ error: { data: { errorCode: "PERMISSION_DENIED" } } });
    expect(calls).not.toHaveBeenCalled();
    expect(await proxy("session.setCompactionProgress", { sessionId: "B" })).toMatchObject({ error: { data: { errorCode: "PERMISSION_DENIED" } } });
    expect(calls).not.toHaveBeenCalled();
    expect(await proxy("session.setCompactionProgress", { sessionId: "A", progress: { version: 1, id: "slot", throughMessageId: "tail", phase: "running", attempt: 1 } })).toMatchObject({ result: { ok: true } });
    expect(await proxy("session.getContext", { id: "A" })).toMatchObject({ result: { ok: true } });
    // Delegation destinations are tool input, not a transport ownership claim.
    expect(await proxy("tools.execute", { sessionId: "A", toolName: "SessionTask", args: { sessionId: "B" } })).toMatchObject({ result: { ok: true } });
    expect(calls).toHaveBeenLastCalledWith("tools.execute", { sessionId: "A", toolName: "SessionTask", args: { sessionId: "B" } });
    const events: unknown[] = [];
    pool.onNotification((method, params) => { if (method === "agent.event") events.push(params); });
    await pool.call("test.notify", { sessionId: "A", envelope: { sessionId: "B" } });
    expect(events).toEqual([]);
    await pool.dispose();
    expect(notifications.size).toBe(0);
  });

  it("reads canonical Task receipts only inside the owning session", async () => {
    const { pool, snapshot, calls } = fixture();
    pool.setAssistantSessionResolver(async () => false);
    await snapshot("A");
    const proxy = (params: Record<string, unknown>, sourceSessionId = "A") =>
      pool.call<{ result?: unknown; error?: { code: number; data?: unknown } }>("test.proxy", {
        sessionId: "A", request: { method: "session.getMessage", params, sourceSessionId },
      });
    for (const [params, source] of [
      [{ id: "B", messageId: "task" }, "A"],
      [{ id: "B", sessionId: "A", messageId: "task" }, "A"],
      [{ id: "A", messageId: "task" }, "B"],
    ] as const) {
      expect(await proxy(params, source)).toMatchObject({ error: { data: { errorCode: "PERMISSION_DENIED" } } });
    }
    expect(calls).not.toHaveBeenCalled();
    expect(await proxy({ id: "A", messageId: "task" })).toMatchObject({ result: { ok: true } });
    expect(calls).toHaveBeenCalledExactlyOnceWith("session.getMessage", { id: "A", messageId: "task" });
  });

  it("scopes identical instruction ids to their worker and preserves anonymous legacy requests", async () => {
    const { pool, snapshot, calls } = fixture();
    const waiting = new Map<string, () => void>();
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    pool.setProjectInstructionRoot("A", "bound-root");
    pool.setProjectInstructionRoot("B", "bound-root");
    pool.setProjectInstructionResolver(async ({ sessionId, path }) => {
      const key = path.endsWith("legacy") ? "legacy" : sessionId;
      await new Promise<void>((resolve) => {
        waiting.set(key, resolve);
        if (waiting.size === 3) ready();
      });
      return { entries: [{ source: "fixture", content: key }] };
    });
    await snapshot("A"); await snapshot("B");
    const request = (sessionId: string, method: string, params: Record<string, unknown>) =>
      pool.call<{ result?: unknown; error?: unknown }>("test.proxy", {
        sessionId, request: { method, sourceSessionId: sessionId, params: { sessionId, ...params } },
      });
    const first = request("A", "project.instructions.resolve", { path: "first", requestId: "shared" });
    const sibling = request("B", "project.instructions.resolve", { path: "second", requestId: "shared" });
    const legacy = request("A", "project.instructions.resolve", { path: "legacy" });
    await started;
    expect(await request("A", "project.instructions.cancel", { sessionId: "B", requestId: "shared" }))
      .toMatchObject({ error: { data: { errorCode: "PERMISSION_DENIED" } } });
    expect(await request("A", "project.instructions.cancel", {})).toMatchObject({ error: { code: -32602 } });
    expect(await request("A", "project.instructions.cancel", { requestId: "shared" })).toMatchObject({ result: { cancelled: true } });
    expect((await first).error).toBeDefined();
    for (const release of waiting.values()) release();
    expect(await sibling).toMatchObject({ result: { entries: [{ content: "B" }] } });
    expect(await legacy).toMatchObject({ result: { entries: [{ content: "legacy" }] } });
    expect(calls).not.toHaveBeenCalled();
  });

  it("does not spawn for status/cancel polling, and native sessions get separate discovery indexes", async () => {
    const { pool, snapshot, notifications } = fixture();
    await pool.call("agent.getStatus", { sessionId: "absent" });
    await pool.call("agent.abort", { sessionId: "absent", turnId: "gone" });
    expect(notifications.size).toBe(0);
    const control = await snapshot();
    const native = await pool.call<Snapshot>("agent.prompt", { sessionId: "native-pi:one" });
    pids.add(native.pid);
    expect(native.discovered).toBe(true);
    expect(native.pid).not.toBe(control.pid);
    expect((await pool.call<Snapshot>("native.session.get", { id: "native-pi:one" })).pid).toBe(native.pid);
  });

  it.each(["agent_end", "abort"])("keeps delegates and undelivered reports on the owner after %s", async (end) => {
    const { pool, snapshot, notifications } = fixture();
    const sessionId = "A";
    const turn = { sessionId, turnId: "one" };
    const owner = await pool.call<Snapshot>("agent.prompt", turn);
    pids.add(owner.pid);
    if (end === "abort") await pool.call("agent.abort", turn);
    await pool.call("test.notify", { sessionId, envelope: { ...turn, event: { type: "agent_end" } } });
    const events: unknown[] = [];
    pool.onNotification((method, params) => events.push({ method, params }));
    await pool.call("test.subagents", { sessionId, runningSubagents: 1 });
    await expect(pool.call("agent.getStatus", { sessionId })).resolves.toMatchObject({
      status: { isRunning: false, runningSubagents: 1, pendingSubagentReports: 0 },
    });
    await pool.reapIdleWorkers(Date.now() + 600_000);
    const child = { ...turn, parentToolCallId: "task", event: { type: "tool_end", toolCallId: "read" } };
    await pool.call("test.notify", { sessionId, envelope: child });
    const reports = [{ delegationId: "task", report: "done" }];
    await pool.call("test.subagents", { sessionId, runningSubagents: 0, reports });
    await pool.reapIdleWorkers(Date.now() + 600_000);
    expect((await snapshot(sessionId)).pid).toBe(owner.pid);
    await expect(pool.call("agent.pendingSubagentReports", { sessionId })).resolves.toEqual({ ready: true, token: "task" });
    expect(events).toEqual([
      { method: "subagent.status", params: { sessionId, runningSubagents: 1, pendingSubagentReports: 0 } },
      { method: "agent.event", params: child },
      { method: "subagent.status", params: { sessionId, runningSubagents: 0, pendingSubagentReports: 1 } },
      { method: "subagent.deliveriesReady", params: { sessionId } },
    ]);
    await pool.call("test.subagents", { sessionId, runningSubagents: 0 });
    await pool.reapIdleWorkers(Date.now() + 600_000);
    await expect(pool.call("agent.pendingSubagentReports", { sessionId })).resolves.toEqual({ ready: false, token: "" });
    expect(notifications.size).toBe(0);
  });

  it("does not revive a closing session for report polling", async () => {
    const { pool, snapshot, notifications } = fixture();
    const params = { sessionId: "A" };
    await snapshot(params.sessionId);
    const [, pending] = await Promise.all([
      pool.call("agent.disposeSession", params),
      pool.call("agent.pendingSubagentReports", params),
    ]);
    expect(pending).toEqual({ ready: false, token: "" });
    expect(notifications.size).toBe(0);
  });

  it("forwards only owner-bound status and delivery notifications", async () => {
    const { pool } = fixture();
    const events: unknown[] = [];
    pool.onNotification((method, params) => events.push({ method, params }));
    for (const method of ["subagent.status", "subagent.deliveriesReady", "agent.status"]) {
      await pool.call("test.notify", { method, sessionId: "A", envelope: { sessionId: "B" } });
      await pool.call("test.notify", { method, sessionId: "A", envelope: {} });
      await pool.call("test.notify", { method, envelope: { sessionId: null } });
    }
    const status = { sessionId: "A", isRunning: false, runningSubagents: 0, pendingSubagentReports: 1 };
    await pool.call("test.notify", { method: "agent.status", sessionId: "B", envelope: { status } });
    await pool.call("test.notify", { method: "agent.status", sessionId: "B", envelope: { sessionId: "B", status } });
    await pool.call("test.notify", { method: "agent.status", sessionId: "A", envelope: { status } });
    expect(events).toEqual([{ method: "agent.status", params: { status } }]);
  });

  it("reaps only child-confirmed idle workers and recreates them lazily", async () => {
    const { pool, snapshot } = fixture();
    const idle = await snapshot("idle");
    const busy = await snapshot("background");
    await pool.call("test.block", { sessionId: "background", blocked: true });
    await pool.reapIdleWorkers(Date.now() + 600_000);
    expect(() => process.kill(idle.pid, 0)).toThrow();
    expect((await snapshot("background")).pid).toBe(busy.pid);
    expect((await snapshot("idle")).pid).not.toBe(idle.pid);
  });

  it("reserves initialization before an idle sweep", async () => {
    const { pool, snapshot } = fixture();
    const start = pool.call<Snapshot>("agent.prompt", { sessionId: "A" });
    await pool.reapIdleWorkers(Date.now() + 600_000);
    const admitted = await start;
    pids.add(admitted.pid);
    expect((await snapshot("A")).pid).toBe(admitted.pid);
  });

  it("reserves configuration rehydration during idle cleanup", async () => {
    const { pool, snapshot, notifications } = fixture();
    const before = await snapshot("A");
    const configuring = notification(pool, "test.configuring");
    const update = pool.call("sidecar.configure", { holdConfigure: true });
    await configuring;
    await pool.reapIdleWorkers(Date.now() + 600_000);
    for (const handler of notifications) handler("test.finishConfigure", { sessionId: "A" });
    await update;
    expect((await snapshot("A")).pid).toBe(before.pid);
  });

  it.each(["agent.prompt", "sidecar.configure"])("keeps a worker when %s arrives during release", async (method) => {
    const { pool, snapshot, notifications } = fixture();
    const before = await snapshot("A");
    await pool.call("sidecar.configure", { holdRelease: true });
    const releasing = notification(pool, "test.releasing");
    const reap = pool.reapIdleWorkers(Date.now() + 600_000);
    await releasing;
    const work = pool.call(method, method === "agent.prompt" ? { sessionId: "A" } : { marker: "new" });
    for (const handler of notifications) handler("test.finishRelease", { sessionId: "A" });
    await Promise.all([work, reap]);
    expect((await snapshot("A")).pid).toBe(before.pid);
  });

  it("cancels starts still awaiting initialization without dispatching a prompt", async () => {
    const { pool, snapshot } = fixture();
    const start = pool.call("agent.prompt", { sessionId: "A" });
    const rejected = expect(start).rejects.toThrow("cancelled before dispatch");
    await pool.call("agent.abort", { sessionId: "A" });
    await rejected;
    expect((await snapshot("A")).prompts).toBe(0);
  });

  it("disposal rejects pending calls, never reports crashes, and prevents worker resurrection", async () => {
    const { pool, snapshot } = fixture();
    const exits = vi.fn(); pool.onExit(exits);
    await snapshot("A");
    const started = notification(pool, "test.pending");
    const pending = pool.call("test.hang", { sessionId: "A" });
    const rejected = expect(pending).rejects.toThrow("disposed");
    await started;
    await Promise.all([pool.dispose(), pool.dispose()]);
    await rejected;
    await expect(pool.call("agent.prompt", { sessionId: "A" })).rejects.toThrow("disposed");
    expect(exits).not.toHaveBeenCalled();
  });

  it("cleans up a worker disposed during initialization", async () => {
    const { pool, notifications } = fixture();
    const pending = pool.call("agent.prompt", { sessionId: "A" });
    const rejected = expect(pending).rejects.toThrow();
    await pool.call("agent.disposeSession", { sessionId: "A" });
    await rejected;
    expect(notifications.size).toBe(0);
  });

  it("initialization refusal removes the failed worker and permits a corrected lazy start", async () => {
    const { pool, snapshot, notifications } = fixture();
    await expect(pool.call("sidecar.configure", { failInit: true })).rejects.toThrow("init refused");
    expect(notifications.size).toBe(0);
    await pool.call("sidecar.configure", { failInit: false });
    expect((await snapshot("A")).configuration.failInit).toBe(false);
  });

  it("spawn failure rejects immediately and reports only the affected session", async () => {
    const { pool } = fixture("asterdesk-nonexistent-fixture-executable");
    const exits: SessionSidecarExit[] = []; pool.onExit((event) => exits.push(event));
    await expect(pool.call("agent.prompt", { sessionId: "A" })).rejects.toMatchObject({
      errorCode: "AGENT_UNAVAILABLE",
      data: { errorCode: "AGENT_UNAVAILABLE", retriable: true },
    });
    expect(exits).toMatchObject([{ sessionId: "A", intentional: false }]);
  });

  it("startup crash surfaces AGENT_UNAVAILABLE with exit code and redacted stderr diagnostics", async () => {
    const pool = new SessionSidecarPool({
      launch: {
        command: process.execPath,
        args: [
          "-e",
          "process.stderr.write('[agent-sidecar] ready (host-proxy mode)\\n'); process.stderr.write('[ERROR:base\\\\i18n\\\\icu_util.cc:232] Invalid file descriptor to ICU data received. Bearer supersecretvalue123\\n'); setTimeout(() => process.exit(42), 20);",
        ],
      },
      onStderr() {},
    });
    pools.push(pool);
    await expect(pool.call("agent.prompt", { sessionId: "A" })).rejects.toMatchObject({
      errorCode: "AGENT_UNAVAILABLE",
      message: expect.stringContaining("agent sidecar exited (code 42)"),
      data: {
        errorCode: "AGENT_UNAVAILABLE",
        retriable: true,
        exitCode: 42,
        stderrTail: [expect.stringContaining("Invalid file descriptor to ICU data received.")],
      },
    });
    const diagnostic = formatSidecarExitDiagnostic({
      code: 42,
      stderrTail: [
        "[agent-sidecar] ready (host-proxy mode)",
        "[agent-sidecar] memory {\"rss\":123}",
        "fatal: Authorization: Bearer supersecretvalue123",
      ],
    });
    expect(diagnostic.message).toContain("agent sidecar exited (code 42)");
    expect(diagnostic.message).not.toContain("supersecretvalue123");
    expect(diagnostic.message).not.toContain("[agent-sidecar] ready");
    expect(diagnostic.message).not.toContain("[agent-sidecar] memory");
    expect(diagnostic.stderrTail).toEqual(["fatal: Authorization: Bearer [REDACTED]"]);
  });
});


it("resolves OS proxy routes in the parent for existing, new and control workers", async () => {
  const { pool, snapshot, calls } = fixture();
  pool.setAssistantSessionResolver(async () => true);
  await snapshot("A");
  const resolve = vi.fn(async () => "PROXY localhost:7897");
  pool.setSystemProxyResolver(resolve);
  for (const sessionId of ["A", "B", undefined]) {
    await snapshot(sessionId);
    const request = (url: string) => pool.call<{ result?: string; error?: unknown }>("test.proxy", {
      ...(sessionId ? { sessionId } : {}),
      request: { method: "network.resolveProxy", params: { url } },
    });
    expect(await request("https://model.example/v1/responses")).toMatchObject({ result: "PROXY localhost:7897" });
    for (const url of ["file:///private", "https://user:secret@model.example/", "not-a-url"]) {
      expect((await request(url)).error).toBeDefined();
    }
  }
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(calls).not.toHaveBeenCalled();
});


type ActivationSnapshot = {
  pid: number;
  activation?: { enabled: boolean };
  requests: Array<{ method: string; params: Record<string, unknown> }>;
};
function activationFixture(holdConfigure = false) {
  const context = fixture(process.execPath, ["-e", `
    const requests = [];
    const waiting = new Map();
    let activation;
    let configuration = {};
    let settings = {};
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const snapshot = () => ({ pid: process.pid, activation, requests });
    require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
      const { id, method, params = {} } = JSON.parse(line);
      if (!method) return;
      if (id === undefined) { waiting.get(params.method ?? method)?.(); return; }
      const hold = (event, finish) => new Promise((resolve) => {
        waiting.set(finish, () => { waiting.delete(finish); resolve(); });
        send({ method: event, params: {} });
      });
      if (method === "sidecar.configure") {
        requests.push({ method, params });
        configuration = { ...configuration, ...params };
        if (${holdConfigure}) await hold("test.configuring", "test.finishConfigure");
      } else if (method === "test.settings") {
        settings = params;
      } else if (method === "agent.setTaskProgressEnabled") {
        requests.push({ method, params });
        if (settings.holdActivation) {
          settings.holdActivation = false;
          await hold("test.activating", "test.finishActivation");
        }
        if (settings.failActivation) {
          send({ id, error: { code: -32000, message: "activation refused" } });
          return;
        }
        activation = params;
      } else if (method === "agent.prompt") {
        requests.push({ method, params });
      } else if (method === "agent.disposeSession" && settings.holdDispose) {
        await hold("test.disposing", "test.finishDispose");
      } else if (method === "sidecar.releaseIdleSession") {
        if (configuration.holdRelease) await hold("test.releasing", "test.finishRelease");
        send({ id, result: { released: true } });
        return;
      }
      send({ id, result: snapshot() });
    });
  `]);
  return {
    ...context,
    snapshot: async (sessionId?: string) => {
      const result = await context.pool.call<ActivationSnapshot>("test.snapshot", sessionId ? { sessionId } : {});
      pids.add(result.pid);
      return result;
    },
  };
}

const activationMethod = "agent.setTaskProgressEnabled";
describe("task progress activation across session workers", () => {
  it("broadcasts to two active sessions and an existing control worker without creating absent sessions", async () => {
    const { pool, snapshot, notifications } = activationFixture();
    await pool.call("agent.prompt", { sessionId: "A" });
    await pool.call("agent.prompt", { sessionId: "B" });
    const before = await Promise.all([snapshot("A"), snapshot("B"), snapshot()]);
    await expect(pool.call(activationMethod, { enabled: true })).resolves.toMatchObject({ ok: true });
    const after = await Promise.all([snapshot("A"), snapshot("B"), snapshot()]);
    expect(after.map((worker) => worker.pid)).toEqual(before.map((worker) => worker.pid));
    for (const worker of after) {
      expect(worker.activation).toEqual({ enabled: true });
      expect(worker.requests.filter(({ method }) => method === activationMethod))
        .toEqual([{ method: activationMethod, params: { enabled: true } }]);
    }
    await pool.call("agent.getStatus", { sessionId: "absent" });
    expect(notifications.size).toBe(3);
  });

  it("keeps an empty pool empty and replays only the latest activation before a future prompt", async () => {
    const { pool, snapshot, notifications } = activationFixture();
    await pool.call(activationMethod, { enabled: true });
    await pool.call(activationMethod, { enabled: false });
    await pool.call("agent.getStatus", { sessionId: "absent" });
    expect(notifications.size).toBe(0);
    const first = await pool.call<ActivationSnapshot>("agent.prompt", { sessionId: "future" });
    pids.add(first.pid);
    expect(first.activation).toEqual({ enabled: false });
    expect(first.requests.map(({ method }) => method)).toEqual(["sidecar.configure", activationMethod, "agent.prompt"]);
    expect((await snapshot("future")).pid).toBe(first.pid);
    expect(notifications.size).toBe(1);
  });

  it("does not create a control process when broadcasting to session workers", async () => {
    const { pool, snapshot, notifications } = activationFixture();
    await snapshot("A");
    await snapshot("B");
    await pool.call(activationMethod, { enabled: true });
    expect(notifications.size).toBe(2);
    expect((await snapshot("A")).activation).toEqual({ enabled: true });
    expect((await snapshot("B")).activation).toEqual({ enabled: true });
  });

  it("applies the latest activation after initialization and before the first prompt", async () => {
    const { pool, notifications } = activationFixture(true);
    const configuring = notification(pool, "test.configuring");
    const prompt = pool.call<ActivationSnapshot>("agent.prompt", { sessionId: "A" });
    await configuring;
    const enable = pool.call(activationMethod, { enabled: true });
    const disable = pool.call(activationMethod, { enabled: false });
    for (const handler of notifications) handler("test.finishConfigure", { sessionId: "A" });
    const [first] = await Promise.all([prompt, enable, disable]);
    pids.add(first.pid);
    expect(first.activation).toEqual({ enabled: false });
    expect(first.requests.map(({ method }) => method)).toEqual(["sidecar.configure", activationMethod, "agent.prompt"]);
  });

  it("serializes overlapping toggles so the latest state wins before a following prompt", async () => {
    const { pool, snapshot, notifications } = activationFixture();
    await snapshot("A");
    await pool.call("test.settings", { sessionId: "A", holdActivation: true });
    const activating = notification(pool, "test.activating");
    const enable = pool.call(activationMethod, { enabled: true });
    await activating;
    const disable = pool.call(activationMethod, { enabled: false });
    const prompt = pool.call<ActivationSnapshot>("agent.prompt", { sessionId: "A" });
    for (const handler of notifications) handler("test.finishActivation", { sessionId: "A" });
    const [first] = await Promise.all([prompt, enable, disable]);
    expect(first.activation).toEqual({ enabled: false });
    expect(first.requests.map(({ method }) => method)).toEqual(["sidecar.configure", activationMethod, activationMethod, "agent.prompt"]);
    expect((await snapshot("A")).activation).toEqual({ enabled: false });
    expect(notifications.size).toBe(1);
  });

  it("reserves activation while an idle release is in flight", async () => {
    const { pool, snapshot, notifications } = activationFixture();
    const before = await snapshot("A");
    await pool.call("sidecar.configure", { holdRelease: true });
    const releasing = notification(pool, "test.releasing");
    const reap = pool.reapIdleWorkers(Date.now() + 600_000);
    await releasing;
    const update = pool.call(activationMethod, { enabled: true });
    for (const handler of notifications) handler("test.finishRelease", { sessionId: "A" });
    await Promise.all([update, reap]);
    expect(await snapshot("A")).toMatchObject({ pid: before.pid, activation: { enabled: true } });
  });

  it("does not revive a closing worker and initializes its replacement with the latest state", async () => {
    const { pool, snapshot, notifications } = activationFixture();
    const before = await snapshot("A");
    await pool.call("test.settings", { sessionId: "A", holdDispose: true });
    const disposing = notification(pool, "test.disposing");
    const close = pool.call("agent.disposeSession", { sessionId: "A" });
    await disposing;
    const update = pool.call(activationMethod, { enabled: false });
    for (const handler of notifications) handler("test.finishDispose", { sessionId: "A" });
    await Promise.all([close, update]);
    expect(notifications.size).toBe(0);
    const replacement = await pool.call<ActivationSnapshot>("agent.prompt", { sessionId: "A" });
    pids.add(replacement.pid);
    expect(replacement.pid).not.toBe(before.pid);
    expect(replacement.activation).toEqual({ enabled: false });
    expect(replacement.requests.map(({ method }) => method)).toEqual(["sidecar.configure", activationMethod, "agent.prompt"]);
  });

  it("reports activation failure, removes only the failed worker, and recovers lazily", async () => {
    const { pool, snapshot } = activationFixture();
    const failed = await snapshot("A");
    const healthy = await snapshot("B");
    await pool.call("test.settings", { sessionId: "A", failActivation: true });
    const exits: SessionSidecarExit[] = [];
    pool.onExit((info) => exits.push(info));
    await expect(pool.call(activationMethod, { enabled: true })).rejects.toThrow("activation refused");
    expect(exits).toMatchObject([{ sessionId: "A", intentional: false }]);
    expect(await snapshot("B")).toMatchObject({ pid: healthy.pid, activation: { enabled: true } });
    const restored = await snapshot("A");
    expect(restored.pid).not.toBe(failed.pid);
    expect(restored.activation).toEqual({ enabled: true });
  });
});


it("reads plugin context only for the bound managed session, never control or native sessions", async () => {
  const { pool, snapshot } = fixture();
  const reader = vi.fn(async () => ({ contributions: [{pluginId: "local.test", text: "private context"}], hasProviders: true }));
  await snapshot("A");
  pool.setPluginModelContextReader(reader);
  const proxy = (worker: string | undefined, target: string) => pool.call<{result?: unknown; error?: unknown}>("test.proxy", {
    ...(worker ? { sessionId: worker } : {}), request: { method: "plugins.modelContext.read", params: {sessionId: target, turnId: "turn"} },
  });
  for (const worker of ["A", "B"]) {
    await snapshot(worker);
    expect(await proxy(worker, worker)).toMatchObject({ result: {contributions:[{pluginId:"local.test",text:"private context"}]} });
    expect((await proxy(worker, "other")).error).toBeDefined();
  }
  await snapshot();
  expect((await proxy(undefined, "A")).error).toBeDefined();
  await snapshot("native-pi:1");
  expect((await proxy("native-pi:1", "native-pi:1")).error).toBeDefined();
  expect(reader).toHaveBeenCalledTimes(2);
  pool.dispose();
});
