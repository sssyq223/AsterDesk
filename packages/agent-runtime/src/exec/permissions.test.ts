import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RuntimeHost } from "../host-client.js";
import { ExecPermissions } from "./permissions.js";

function fixture() {
  const calls: Array<{ method: string; params: unknown }> = [];
  let serial = 0;
  const host: RuntimeHost = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      return (method === "tools.exec.begin" ? { scope: `scope-${++serial}` } : {}) as T;
    },
  };
  const permissions = new ExecPermissions(host, "session");
  const tool: AgentTool = {
    name: "Read", label: "Read", description: "Fixture read", parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({ content: [], details: {} }),
  };
  return { host, calls, permissions, tool };
}

describe("Host-owned exec read leases", () => {
  it("binds concurrent native reads to one scope and releases their identities on success and failure", async () => {
    const f = fixture();
    const lease = await f.permissions.open("exec", "await tools.Read({path:'a'});");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const native: AgentTool = { ...f.tool, execute: async (id) => {
      expect(f.permissions.scope(id)).toBe("scope-1");
      await barrier;
      if (id.endsWith("2")) throw new Error("native failure");
      return { content: [], details: {} };
    } };
    const read = lease.bind(native);
    const first = read.execute("exec/read/1", { path: "a" });
    const second = read.execute("exec/read/2", { path: "b" });
    expect(f.permissions.scope("unrelated")).toBeUndefined();
    release();
    expect((await Promise.allSettled([first, second])).map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    for (const id of ["exec/read/1", "exec/read/2"]) expect(f.permissions.scope(id)).toBeUndefined();
    await lease.close();
    await lease.close();
    expect(f.calls.map((call) => call.method)).toEqual(["tools.exec.begin", "tools.exec.end"]);
    expect(f.calls[1].params).toEqual({ sessionId: "session", scope: "scope-1" });
    const next = await f.permissions.open("next", "return 1;");
    await next.close();
    expect(f.calls[3].params).toEqual({ sessionId: "session", scope: "scope-2" });
  });

  it.each(["parent", "nested"])("revokes on %s cancellation before waiting for native cleanup", async (target) => {
    const f = fixture();
    const parent = new AbortController();
    const nested = new AbortController();
    const lease = await f.permissions.open("exec", "return 1;", parent.signal);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const running = lease.bind({ ...f.tool, execute: async () => {
      await barrier;
      return { content: [], details: {} };
    } }).execute("exec/read/1", { path: "a" }, nested.signal);
    (target === "parent" ? parent : nested).abort();
    expect(f.calls.at(-1)).toEqual({ method: "tools.exec.end", params: { sessionId: "session", scope: "scope-1" } });
    release();
    await running;
    await lease.close();
    expect(f.calls.filter((call) => call.method === "tools.exec.end")).toHaveLength(1);
  });

  it("closes a scope returned after Stop and reports cleanup failures", async () => {
    const f = fixture();
    const stop = new AbortController();
    let complete!: (value: { scope: string }) => void;
    const begin = new Promise<{ scope: string }>((resolve) => { complete = resolve; });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const end = vi.fn(async (_params: unknown) => { throw new Error("Host disconnected"); });
    f.host.call = <T>(method: string, params?: unknown): Promise<T> => method === "tools.exec.begin"
      ? begin as Promise<T> : end(params);
    try {
      const opening = f.permissions.open("exec", "return 1;", stop.signal);
      stop.abort();
      await expect(opening).rejects.toMatchObject({ errorCode: "TOOL_ABORTED" });
      expect(end).not.toHaveBeenCalled();
      complete({ scope: "late-scope" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(end).toHaveBeenCalledWith({ sessionId: "session", scope: "late-scope" });
      expect(warn).toHaveBeenCalledWith("[exec] Late scope cleanup failed.");
    } finally { warn.mockRestore(); }
  });

  it("still reports normal close failures to the caller", async () => {
    const f = fixture();
    const lease = await f.permissions.open("exec", "return 1;");
    f.host.call = () => Promise.reject(new Error("Host disconnected"));
    await expect(lease.close()).rejects.toThrow("Host disconnected");
  });

  it("fails closed when the Host does not issue a capability", async () => {
    const f = fixture();
    f.host.call = async <T>() => ({}) as T;
    await expect(f.permissions.open("exec", "return 1;")).rejects.toThrow("Host did not create");
  });
});
