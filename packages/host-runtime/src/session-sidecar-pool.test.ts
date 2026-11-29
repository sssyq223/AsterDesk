import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { SessionSidecarPool, type SessionSidecarExit } from "./session-sidecar-pool.js";
import type { SidecarHostLink } from "./agent-sidecar.js";
import type { ProcessExitHandler } from "./host-process.js";

type Snapshot = { pid: number; prompts: number; discovered: boolean; configuration: Record<string, unknown>; notifications: unknown[] };
const pools: SessionSidecarPool[] = [];
const pids = new Set<number>();
function fixture(command = process.execPath) {
  const pool = new SessionSidecarPool({ launch: { command, args: [fileURLToPath(new URL("./fixtures/session-worker.mjs", import.meta.url))] }, onStderr() {} });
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
    await expect(pool.call("agent.prompt", { sessionId: "A" })).rejects.toThrow();
    expect(exits).toMatchObject([{ sessionId: "A", intentional: false }]);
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
