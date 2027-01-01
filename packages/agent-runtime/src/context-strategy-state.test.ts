import { expect, it } from "vitest";
import type { RuntimeHost } from "./host-client.js";
import { nextStrategyGeneration, strategyContext } from "./context-strategy-state.js";

const owner = { sessionId: "session", pluginId: "plugin", strategyId: "strategy", leaseId: "lease", leaseGeneration: 1, operationId: "operation", operationGeneration: 1 };
function fixture(values: Record<string, string> = {}) {
  const calls: string[] = [];
  const host: RuntimeHost = { async call<T>(method: string): Promise<T> {
    calls.push(method);
    return (method === "contextStrategy.read" ? { history: "history", revision: "revision", values }
      : { messages: [{ id: "page", role: "user", text: "older history" }], hasMoreBefore: false }) as T;
  } };
  return { host, calls, controller: new AbortController() };
}

it("stages state without persistence, seals capabilities, and leaves the Host snapshot untouched", async () => {
  const values = { before: "old" };
  const f = fixture(values);
  const resources = await strategyContext(f.host, owner, f.controller.signal);
  expect(await resources.context.state.get("before")).toBe("old");
  await resources.context.state.set("before", undefined);
  await resources.context.state.set("__proto__", "literal value");
  const staged = resources.stage();
  expect(staged).toMatchObject({ ...owner, history: "history", revision: "revision" });
  expect(Object.keys(staged.values!)).toEqual(["__proto__"]);
  expect(staged.values!["__proto__"]).toBe("literal value");
  expect(values).toEqual({ before: "old" });
  expect(f.calls).toEqual(["contextStrategy.read"]);
  await expect(resources.context.state.set("late", "no")).rejects.toThrow("operation has ended");
  await expect(resources.context.history.read()).rejects.toThrow("operation has ended");
});

it("rejects invalid key/value and total quotas without changing accepted staged values", async () => {
  const f = fixture();
  const resources = await strategyContext(f.host, owner, f.controller.signal);
  await resources.context.state.set("accepted", "value");
  await expect(resources.context.state.set("", "bad")).rejects.toThrow();
  await expect(resources.context.state.set("x".repeat(129), "bad")).rejects.toThrow();
  await expect(resources.context.state.set("value", "x".repeat(256 * 1024 + 1))).rejects.toThrow();
  await expect(resources.context.state.set("total", "x".repeat(256 * 1024))).rejects.toThrow();
  expect(resources.stage().values).toEqual({ accepted: "value" });
});

it("limits key count, bounds history pages, and does not turn reads into writes", async () => {
  const f = fixture(Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`key${index}`, "value"])));
  const resources = await strategyContext(f.host, owner, f.controller.signal);
  await expect(resources.context.state.set("overflow", "bad")).rejects.toThrow();
  for (let index = 0; index < 8; index++) expect(await resources.context.history.read()).toMatchObject({ hasMoreBefore: false });
  await expect(resources.context.history.read()).rejects.toThrow();
  expect(f.calls.filter(method => method === "contextStrategy.history")).toHaveLength(8);
  expect(resources.stage()).toEqual({ ...owner, history: "history", revision: "revision" });
});

it("revokes state and history capabilities on cancellation", async () => {
  const f = fixture();
  const resources = await strategyContext(f.host, owner, f.controller.signal);
  f.controller.abort();
  await expect(resources.context.state.get("key")).rejects.toThrow();
  await expect(resources.context.history.read()).rejects.toThrow();
  expect(() => resources.stage()).toThrow();
  expect(f.calls).toEqual(["contextStrategy.read"]);
});

it("rejects exhausted or unsafe generation counters rather than reusing a generation", () => {
  expect(nextStrategyGeneration(0)).toBe(1);
  expect(nextStrategyGeneration(Number.MAX_SAFE_INTEGER - 1)).toBe(Number.MAX_SAFE_INTEGER);
  for (const current of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => nextStrategyGeneration(current)).toThrow("Context strategy generation exhausted");
  }
});

it("snapshots the full operation identity before awaiting Host state", async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const identity = { ...owner };
  const calls: unknown[] = [];
  const host: RuntimeHost = { async call<T>(method: string, params?: unknown): Promise<T> {
    calls.push(params);
    if (method === "contextStrategy.read") {
      await waiting;
      return { history: "history", revision: "revision", values: {} } as T;
    }
    return { messages: [], hasMoreBefore: false } as T;
  } };
  const loading = strategyContext(host, identity, new AbortController().signal);
  identity.leaseGeneration = 200;
  identity.operationGeneration = 300;
  identity.operationId = "replaced";
  release();
  const resources = await loading;
  await resources.context.history.read();
  expect(resources.stage()).toMatchObject(owner);
  expect(calls).toEqual([owner, owner]);
});
