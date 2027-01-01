import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONTEXT_STRATEGY, TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS, type PlanExecution, type UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";
import { clearTrustedExtensionCache } from "./extensions/runner.js";

import { genericModelConfig } from "./model-capabilities.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  clearTrustedExtensionCache();
  vi.restoreAllMocks();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const history: UiMessage[] = ["old question", "old answer", "recent question", "recent answer"].map((content, i) => ({
  id: `row-${i}`, role: i % 2 ? "assistant" : "user", status: "complete", content,
  createdAt: new Date(1000 * (i + 1)).toISOString(),
}));
const project = `project(request) { return { operations: [{ kind: "omit", ids: request.entries.filter(e => e.removable).map(e => e.id) }] }; }`;
async function fixture(source = project, overrides: Partial<AgentRuntimeOptions> = {},
  onCall?: (method: string, params: unknown) => unknown | Promise<unknown>, onRuntime?: (runtime: DesktopAgentRuntime) => void, setup = "") {
  const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "asterdesk-context-strategy-"));
  const entry = join(root, "strategy.ts");
  writeFileSync(entry, `import { appendFileSync } from "node:fs";
    export default function(pi) { let activations = 0; const root = ${JSON.stringify(root)};
    pi.registerContextStrategy({ id: "notes", ${source} }); ${setup} }`);
  const requests: string[] = [];
  const calls: Array<{ method: string; params: unknown }> = [];
  const acceptedWrites: unknown[] = [];
  type Identity = { leaseId: string; leaseGeneration: number; operationId?: string; operationGeneration?: number };
  let lease: string | undefined, operation: string | undefined;
  let leaseGeneration = 0, operationGeneration = 0;
  const check = (p: Identity) => {
    if (lease !== p.leaseId || leaseGeneration !== p.leaseGeneration || !p.operationId || operation !== p.operationId ||
        operationGeneration !== p.operationGeneration) throw new Error("Stale strategy operation");
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    requests.push(String(init?.body));
    return new Response(`data: ${JSON.stringify({ id: "reply", choices: [{ index: 0, delta: { role: "assistant", content: "Finished." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const base: AgentRuntimeOptions = {
    sessionId: "fixture", projectPath: root, mode: "agent", thinkingLevel: "off", history,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "", authKind: "none",
      baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    trustedExtensions: [{ id: entry, entry, root, source: "plugin", pluginId: "demo", label: "Demo",
      contextStrategies: [{ id: "notes", apiVersion: 1, name: "Notes" }] }],
    contextStrategy: "plugin:demo/notes",
    host: { onNotification: () => () => {}, async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (method.startsWith("contextStrategy.")) {
        expect(params).not.toHaveProperty("sourceGeneration");
        // Model the embedding transport: stamp a new object, never mutate runtime identities.
        params = { ...(params as Identity), sourceGeneration: 1 };
        const p = params as Identity;
        if (!Number.isSafeInteger(p.leaseGeneration) || p.leaseGeneration <= 0) throw new Error("Invalid lease generation");
        if (method !== "contextStrategy.open" && method !== "contextStrategy.close" &&
            (!Number.isSafeInteger(p.operationGeneration) || p.operationGeneration! <= 0)) throw new Error("Invalid operation generation");
        if (method === "contextStrategy.open") {
          if (p.leaseGeneration <= leaseGeneration) throw new Error("Closed or stale lease");
          leaseGeneration = p.leaseGeneration;
          lease = p.leaseId;
          operationGeneration = 0;
        } else if (method === "contextStrategy.begin") {
          if (lease !== p.leaseId || leaseGeneration !== p.leaseGeneration || !p.operationId || p.operationGeneration! <= operationGeneration) throw new Error("Stale begin");
          operationGeneration = p.operationGeneration!;
          operation = p.operationId;
        } else if (method === "contextStrategy.cancel") {
          if (lease === p.leaseId && leaseGeneration === p.leaseGeneration && p.operationGeneration! >= operationGeneration) {
            operationGeneration = p.operationGeneration!; operation = undefined;
          }
        } else if (method === "contextStrategy.close") {
          if (p.leaseGeneration >= leaseGeneration) { leaseGeneration = p.leaseGeneration; lease = undefined; operation = undefined; }
        } else check(p);
      }
      const result = await onCall?.(method, params);
      if (["contextStrategy.read", "contextStrategy.history", "contextStrategy.write", "contextStrategy.validate"].includes(method)) check(params as Identity);
      if (method === "contextStrategy.write") acceptedWrites.push(params);
      if (["contextStrategy.open", "contextStrategy.begin", "contextStrategy.cancel", "contextStrategy.close"].includes(method)) return { ok: true } as T;
      if (result !== undefined) return result as T;
      if (method === "contextStrategy.read") return { history: "v1", revision: "0", values: {} } as T;
      if (method === "contextStrategy.history") return { messages: [], hasMoreBefore: false } as T;
      return undefined as T;
    } },
    onEvent: () => {}, ...overrides,
  };
  const runtime = new DesktopAgentRuntime(base);
  cleanups.push(async () => { await runtime.dispose(); rmSync(root, { recursive: true, force: true }); });
  onRuntime?.(runtime);
  await runtime.loadTrustedExtensions();
  return { runtime, requests, calls, acceptedWrites, base, root };
}

it.each([undefined, DEFAULT_CONTEXT_STRATEGY, "plugin:demo/notes"])(
  "restores prepared presentation as interrupted without replaying a missing draft (%s)", async contextStrategy => {
    const progress = { version: 1 as const, id: "restored-slot", throughMessageId: "row-3", phase: "prepared" as const,
      attempt: 2, startedAt: "2027-01-01T00:00:00Z" };
    const f = await fixture(project, { contextStrategy, compactionProgress: progress });
    expect(f.runtime.getStatus().compactionProgress).toEqual({ ...progress, phase: "interrupted" });
    await f.runtime.prompt("RESTORED_ACTIVE_TASK");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toContain("RESTORED_ACTIVE_TASK");
    expect(f.requests[0].includes("old answer")).toBe(contextStrategy !== "plugin:demo/notes");
    expect(f.requests[0]).not.toContain("restored-slot");
    expect(f.calls.some(call => call.method === "session.appendCompaction")).toBe(false);
    expect(f.runtime.getStatus().compactionProgress).toEqual({ ...progress, phase: "interrupted" });
  });

it("projects two real prompts without destroying transcript history", async () => {
  const f = await fixture();
  await f.runtime.prompt("live task");
  await f.runtime.prompt("next live task");
  expect(f.requests).toHaveLength(2);
  expect(f.requests.every(wire => !wire.includes("old answer"))).toBe(true);
  expect(f.requests[0].includes("live task")).toBe(true);
  expect(f.calls.some(call => call.method === "contextStrategy.validate")).toBe(true);
  expect(f.calls.some(call => call.method === "session.appendCompaction")).toBe(false);
  expect(f.runtime.getMemoryDiagnostics().historyEntries).toBeGreaterThanOrEqual(history.length);
});

it.each([undefined, DEFAULT_CONTEXT_STRATEGY])("keeps default %s history and never invokes strategy state", async (selected) => {
  const f = await fixture(project, { contextStrategy: selected });
  await f.runtime.prompt("live task");
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(f.calls.some(call => call.method.startsWith("contextStrategy."))).toBe(false);
});

it.each([
  `project() { throw new Error("PRIVATE_CONTENT"); }`,
  `activate() { throw new Error("PRIVATE_CONTENT"); }, ${project}`,
  `project() { return { operations: [{ kind: "omit", ids: ["invented"] }] }; }`,
  `project(request) { return { operations: [{ kind: "omit", ids: [request.entries.find(e => !e.removable).id] }] }; }`,
  `async project(request, ctx) { await ctx.state.set("attempt", "discard"); return { operations: [{ kind: "omit", ids: ["invented"] }] }; }`,
  `project(request) { return { operations: [{ kind: "summarize", ids: [request.entries.find(e => e.removable).id], text: "x".repeat(300000) }] }; }`,
])("falls back to untouched history on failed or invalid projection", async (source) => {
  const f = await fixture(source);
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(f.requests[0].includes("live task")).toBe(true);
  expect(f.calls.some(call => call.method === "contextStrategy.write")).toBe(false);
  const diagnostics = JSON.stringify(f.calls.filter(call => call.method === "extensions.diagnostics.publish"));
  expect(diagnostics).toContain("Context strategy");
  expect(diagnostics).not.toContain("PRIVATE_CONTENT");
});

it("activates once, fences reuse identity, and deactivates once on unload", async () => {
  const f = await fixture(`activate(scope) { scope.setPrompt("strategy activation " + ++activations); }, ${project},
    deactivate() { appendFileSync(root + "/deactivation", "closed"); }`);
  await f.runtime.loadTrustedExtensions();
  await f.runtime.prompt("live task");
  await f.runtime.prompt("next task");
  expect(f.requests.every(wire => wire.includes("strategy activation 1"))).toBe(true);
  expect(f.runtime.matches(f.base)).toBe(true);
  expect(f.runtime.matches({ ...f.base, contextStrategy: DEFAULT_CONTEXT_STRATEGY })).toBe(false);
  expect(f.runtime.matches({ ...f.base, trustedExtensions: [{ ...f.base.trustedExtensions![0]!, pluginRuntimeId: "new" }] })).toBe(false);
  await f.runtime.dispose();
  await f.runtime.dispose();
  expect(readFileSync(join(f.root, "deactivation"), "utf8")).toBe("closed");
});

it("reports an unavailable selection and uses the native request", async () => {
  const f = await fixture(project, { trustedExtensions: [] });
  await f.runtime.prompt("live task");
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(JSON.stringify(f.calls.filter(call => call.method === "extensions.diagnostics.publish"))).toContain("Context strategy");
  expect(f.calls.some(call => call.method.startsWith("contextStrategy."))).toBe(false);
});

it("stages state and history against Host-owned session identity before dispatch", async () => {
  const f = await fixture(`async project(request, ctx) {
    const previous = await ctx.state.get("counter");
    const page = await ctx.history.read("cursor");
    await ctx.state.set("counter", previous ?? "first");
    return { operations: [{ kind: "omit", ids: request.entries.filter(e => e.removable).map(e => e.id) }] };
  }`, { sessionId: "isolated-session" });
  await f.runtime.prompt("live task");
  const stateCalls = f.calls.filter(call => call.method.startsWith("contextStrategy."));
  expect(stateCalls.map(call => call.method)).toEqual(["contextStrategy.open", "contextStrategy.begin", "contextStrategy.read", "contextStrategy.history", "contextStrategy.write", "contextStrategy.cancel"]);
  for (const call of stateCalls) expect(call.params).toMatchObject({ sessionId: "isolated-session", pluginId: "demo", strategyId: "notes" });
  expect(stateCalls.find(call => call.method === "contextStrategy.write")?.params).toMatchObject({ history: "v1", revision: "0", values: { counter: "first" } });
});

it("falls back if Host rejects the strategy state revision", async () => {
  const f = await fixture(project, {}, method => { if (method === "contextStrategy.validate") throw new Error("PRIVATE_STATE"); });
  await f.runtime.prompt("live task");
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(JSON.stringify(f.calls.filter(call => call.method === "extensions.diagnostics.publish"))).not.toContain("PRIVATE_STATE");
});

it.each(["abort", "dispose"] as const)("%s during projection never dispatches fallback or commits late state", async (action) => {
  const entered = deferred<void>();
  const release = deferred<{ messages: []; hasMoreBefore: false }>();
  const f = await fixture(`async project(request, ctx) {
    await ctx.history.read();
    await ctx.state.set("late", "forbidden");
    return { operations: [] };
  }`, {}, method => {
    if (method === "contextStrategy.history") { entered.resolve(); return release.promise; }
  });
  const pending = f.runtime.prompt("live task");
  await entered.promise;
  await f.runtime[action]();
  release.resolve({ messages: [], hasMoreBefore: false });
  await Promise.allSettled([pending]);
  expect(f.requests).toHaveLength(0);
  expect(f.calls.some(call => call.method === "contextStrategy.write" || call.method === "contextStrategy.validate")).toBe(false);
});

it("times out projection, fences late writes, and falls back once", async () => {
  const entered = deferred<void>();
  const release = deferred<{ messages: []; hasMoreBefore: false }>();
  const f = await fixture(`async project(request, ctx) {
    await ctx.history.read();
    await ctx.state.set("late", "forbidden");
    return { operations: [] };
  }`, {}, method => {
    if (method === "contextStrategy.history") { entered.resolve(); return release.promise; }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = f.runtime.prompt("live task");
  await entered.promise;
  await vi.advanceTimersByTimeAsync(TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS + 1);
  vi.useRealTimers();
  await pending;
  release.resolve({ messages: [], hasMoreBefore: false });
  await Promise.resolve();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(f.calls.some(call => call.method === "contextStrategy.write")).toBe(false);
});

it("does not share strategy state between sessions or runtime instances", async () => {
  const stored = new Map<string, Record<string, string>>();
  const rpc = (method: string, params: unknown) => {
    const p = params as { sessionId: string; values?: Record<string, string> };
    if (method === "contextStrategy.read") return { history: "v1", revision: "0", values: stored.get(p.sessionId) ?? {} };
    if (method === "contextStrategy.write") stored.set(p.sessionId, p.values!);
  };
  const source = `async project(request, ctx) { const count = Number(await ctx.state.get("count") ?? "0");
    await ctx.state.set("count", String(count + 1)); return { operations: [] }; }`;
  const a = await fixture(source, { sessionId: "session-a" }, rpc);
  await a.runtime.prompt("task a");
  const b = await fixture(source, { sessionId: "session-b" }, rpc);
  await b.runtime.prompt("task b");
  await a.runtime.prompt("task a again");
  expect(stored.get("session-a")).toEqual({ count: "2" });
  expect(stored.get("session-b")).toEqual({ count: "1" });
});

it("removes staged tools and notifications when activation scope installation fails", async () => {
  const f = await fixture(`activate(scope) {
    scope.registerTool({ name: "strategy_probe", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} },
      async execute() { return { content: [], details: null }; } });
    scope.on("turn_start", () => appendFileSync(root + "/notifications", "forbidden"));
    scope.on("context", () => ({ messages: [] }));
  }, ${project}`);
  await f.runtime.prompt("live task");
  expect(f.requests[0].includes("strategy_probe")).toBe(false);
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(() => readFileSync(join(f.root, "notifications"))).toThrow();
});

it("bounds strategy notification handlers and sanitizes their failures", async () => {
  const f = await fixture(`activate(scope) { scope.on("turn_start", () => { throw new Error("PRIVATE_HANDLER"); }); }, ${project}`);
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(1);
  const diagnostics = JSON.stringify(f.calls.filter(call => call.method === "extensions.diagnostics.publish"));
  expect(diagnostics).toContain("Context strategy");
  expect(diagnostics).not.toContain("PRIVATE_HANDLER");
});

const smallProvider: AgentRuntimeOptions["provider"] = {
  id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "", authKind: "none",
  baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"],
  modelConfig: { ...genericModelConfig("fixture", "https://fixture.invalid/v1"), contextWindow: 32_000, maxTokens: 4_000 },
};
const largeHistory: UiMessage[] = Array.from({ length: 20 }, (_, index) => ({
  id: `long-${index}`, role: index % 2 ? "assistant" : "user", status: "complete",
  content: `historical-${index} ${"x".repeat(6000)}`, createdAt: new Date(1000 * (index + 1)).toISOString(),
}));

it("rejects a valid plan whose final projection exceeds the current model budget", async () => {
  const f = await fixture(`project(request) { return { operations: [{ kind: "summarize",
    ids: [request.entries.find(e => e.removable).id], text: "over-budget-summary ".repeat(8000) }] }; }`, { provider: smallProvider });
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("over-budget-summary")).toBe(false);
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(f.calls.some(call => call.method === "contextStrategy.validate")).toBe(false);
});

it("uses native compaction of original history when a selected strategy fails above budget", async () => {
  const f = await fixture(`project() { throw new Error("failed projection"); }`, { provider: smallProvider, history: largeHistory });
  await f.runtime.prompt("preserve this live task");
  expect(f.calls.some(call => call.method === "session.appendCompaction")).toBe(true);
  expect(f.requests.at(-1)?.includes("preserve this live task")).toBe(true);
  expect(f.runtime.getMemoryDiagnostics().historyEntries).toBeGreaterThanOrEqual(largeHistory.length);
});

it("keeps selected manual compaction native without invoking plugin projection/state", async () => {
  const f = await fixture(`project() { throw new Error("must not run"); }`, { provider: smallProvider, history: largeHistory });
  await f.runtime.compactManually();
  expect(f.calls.some(call => call.method === "session.appendCompaction")).toBe(true);
  expect(f.calls.filter(call => call.method.startsWith("contextStrategy.")).map(call => call.method)).toEqual(["contextStrategy.open"]);
});

it("handles a model compaction request through requested projection, not manual compaction", async () => {
  const f = await fixture(`activate(scope) { scope.on("turn_start", (_event, ctx) => ctx.compact()); },
    project(request) { appendFileSync(root + "/reasons", request.reason + "\\n");
      return { operations: [{ kind: "omit", ids: request.entries.filter(e => e.removable).map(e => e.id) }] }; }`);
  await f.runtime.prompt("live task");
  expect(readFileSync(join(f.root, "reasons"), "utf8")).toBe("requested\n");
  expect(f.calls.some(call => call.method === "session.appendCompaction")).toBe(false);
});

it("runs scoped tools through a real model tool transaction and revokes registration on unload", async () => {
  const f = await fixture(`activate(scope) {
    scope.registerTool({ name: "strategy_probe", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} },
      async execute() { appendFileSync(root + "/executions", "called"); return { content: [{ type: "text", text: "probe result" }], details: null }; } });
    scope.signal.addEventListener("abort", () => {
      try { scope.setPrompt("late"); } catch { appendFileSync(root + "/revocation", "prompt"); }
      try { scope.on("turn_start", () => {}); } catch { appendFileSync(root + "/revocation", "handler"); }
      try { scope.registerTool({ name: "late" }); } catch { appendFileSync(root + "/revocation", "tool"); }
    });
  }, ${project}`);
  vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
    f.requests.push(String(init?.body));
    const delta = f.requests.length <= 2
      ? { role: "assistant", tool_calls: [{ index: 0, id: `probe-${f.requests.length}`, type: "function", function:
        f.requests.length === 1 ? { name: "ToolSearch", arguments: '{"query":"strategy_probe"}' } : { name: "strategy_probe", arguments: "{}" } }] }
      : { role: "assistant", content: "Finished." };
    return new Response(`data: ${JSON.stringify({ id: "reply", choices: [{ index: 0, delta, finish_reason: f.requests.length <= 2 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  await f.runtime.prompt("use the strategy probe");
  expect(f.requests).toHaveLength(3);
  expect(f.requests[2].includes("probe result")).toBe(true);
  expect(readFileSync(join(f.root, "executions"), "utf8")).toBe("called");
  await f.runtime.dispose();
  expect(readFileSync(join(f.root, "revocation"), "utf8")).toBe("prompthandlertool");
});

it("times out activation, revokes late scoped registration, deactivates once and uses native history", async () => {
  const entered = deferred<void>();
  const event = "asterdesk-test-context-strategy-activation";
  process.once(event, () => entered.resolve());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const loading = fixture(`async activate(scope) {
    scope.registerTool({ name: "never_installed", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} },
      async execute() { return { content: [], details: null }; } });
    scope.signal.addEventListener("abort", () => {
      try { scope.on("turn_start", () => {}); } catch { appendFileSync(root + "/activation-revoked", "yes"); }
    });
    process.emit("${event}");
    await new Promise(() => {});
  }, ${project}, deactivate() { appendFileSync(root + "/deactivation", "closed"); }`);
  await entered.promise;
  await vi.advanceTimersByTimeAsync(TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS + 1);
  vi.useRealTimers();
  const f = await loading;
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(f.requests[0].includes("never_installed")).toBe(false);
  await f.runtime.dispose();
  expect(readFileSync(join(f.root, "activation-revoked"), "utf8")).toBe("yes");
  expect(readFileSync(join(f.root, "deactivation"), "utf8")).toBe("closed");
});

it("fences a delayed write before cancelled projection settles and admits the next operation", async () => {
  const entered = deferred<void>(), cancelled = deferred<void>(), releaseWrite = deferred<void>(), cancelAck = deferred<void>();
  let first = true;
  const f = await fixture(`async project(request, ctx) { await ctx.state.set("cache", "value");
    return { operations: [{ kind: "omit", ids: request.entries.filter(e => e.removable).map(e => e.id) }] }; }`, {}, method => {
    if (method === "contextStrategy.write" && first) { first = false; entered.resolve(); return releaseWrite.promise; }
    if (method === "contextStrategy.cancel") { cancelled.resolve(); return cancelAck.promise; }
  });
  let settled = false;
  const pending = f.runtime.prompt("cancel this task").finally(() => { settled = true; });
  await entered.promise;
  const stopping = f.runtime.abort();
  await cancelled.promise;
  expect(settled).toBe(false);
  expect(f.requests).toHaveLength(0);
  cancelAck.resolve();
  await stopping;
  await pending;
  releaseWrite.resolve();
  await Promise.resolve();
  expect(f.acceptedWrites).toHaveLength(0);
  await f.runtime.prompt("next operation");
  expect(f.requests).toHaveLength(1);
  expect(f.acceptedWrites).toHaveLength(1);
  const begins = f.calls.filter(call => call.method === "contextStrategy.begin").map(call => call.params as { leaseId: string; operationId: string });
  expect(begins).toHaveLength(2);
  expect(begins[0]!.leaseId).toBe(begins[1]!.leaseId);
  expect(begins[0]!.operationId).not.toBe(begins[1]!.operationId);
  for (const identity of begins) {
    expect(identity.leaseId).toMatch(/^[0-9a-f-]{36}$/);
    expect(identity.operationId).toMatch(/^[0-9a-f-]{36}$/);
  }
});

it.each(["contextStrategy.open", "contextStrategy.begin"])("falls back without exposing private details when Host rejects %s", async methodToReject => {
  const f = await fixture(`activate() { appendFileSync(root + "/activated", "yes"); }, ${project}`, {}, method => {
    if (method === methodToReject) throw new Error("PRIVATE_SELECTION_REVOKED");
  });
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("old answer")).toBe(true);
  expect(f.acceptedWrites).toHaveLength(0);
  expect(f.calls.some(call => call.method === "contextStrategy.read")).toBe(false);
  if (methodToReject === "contextStrategy.open") expect(() => readFileSync(join(f.root, "activated"))).toThrow();
  const diagnostics = JSON.stringify(f.calls.filter(call => call.method === "extensions.diagnostics.publish"));
  expect(diagnostics).toContain("Context strategy");
  expect(diagnostics).not.toContain("PRIVATE_SELECTION_REVOKED");
});

it("does not dispatch a provider request when operation fencing fails", async () => {
  const f = await fixture(project, {}, method => { if (method === "contextStrategy.cancel") throw new Error("PRIVATE_CANCEL"); });
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(0);
  expect(JSON.stringify(f.calls.filter(call => call.method === "extensions.diagnostics.publish"))).not.toContain("PRIVATE_CANCEL");
});

it("revokes scope synchronously but awaits the Host close acknowledgement on disposal", async () => {
  const closed = deferred<void>(), ack = deferred<void>();
  const f = await fixture(`activate(scope) { scope.signal.addEventListener("abort", () => appendFileSync(root + "/scope-revoked", "yes")); }, ${project}`,
    {}, method => { if (method === "contextStrategy.close") { closed.resolve(); return ack.promise; } });
  let settled = false;
  const disposal = f.runtime.dispose().finally(() => { settled = true; });
  expect(readFileSync(join(f.root, "scope-revoked"), "utf8")).toBe("yes");
  await closed.promise;
  expect(settled).toBe(false);
  ack.resolve();
  await disposal;
});

it.each(["timeout", "dispose"] as const)("closes a late opening lease after %s without activating plugin code", async action => {
  const opened = deferred<void>(), release = deferred<void>(), constructed = deferred<DesktopAgentRuntime>(), secondClose = deferred<void>();
  let closes = 0;
  if (action === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const loading = fixture(`activate() { appendFileSync(root + "/activated", "forbidden"); }, ${project}`, {}, method => {
    if (method === "contextStrategy.open") { opened.resolve(); return release.promise; }
    if (method === "contextStrategy.close" && ++closes === 2) secondClose.resolve();
  }, runtime => constructed.resolve(runtime));
  await opened.promise;
  const runtime = await constructed.promise;
  if (action === "timeout") {
    await vi.advanceTimersByTimeAsync(TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS + 1);
    vi.useRealTimers();
  } else await runtime.dispose();
  const f = await loading;
  expect(closes).toBe(1);
  release.resolve();
  await secondClose.promise;
  expect(() => readFileSync(join(f.root, "activated"))).toThrow();
  expect(f.calls.some(call => call.method === "contextStrategy.begin")).toBe(false);
  if (action === "timeout") {
    await runtime.prompt("fallback task");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].includes("old answer")).toBe(true);
  } else expect(f.requests).toHaveLength(0);
});

it("times out a pending begin, fences it, and does not cancel a newer projection when its reply arrives", async () => {
  const entered = deferred<void>(), release = deferred<void>(), lateCancel = deferred<void>();
  let oldOperation: string | undefined, oldCancels = 0;
  const f = await fixture(project, {}, (method, params) => {
    const p = params as { operationId?: string };
    if (method === "contextStrategy.begin" && !oldOperation) {
      oldOperation = p.operationId;
      entered.resolve();
      return release.promise;
    }
    if (method === "contextStrategy.cancel" && p.operationId === oldOperation && ++oldCancels === 2) lateCancel.resolve();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const first = f.runtime.prompt("begin timeout");
  await entered.promise;
  await vi.advanceTimersByTimeAsync(TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS + 1);
  vi.useRealTimers();
  await first;
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("old answer")).toBe(true);
  await f.runtime.prompt("new operation");
  expect(f.requests).toHaveLength(2);
  expect(f.requests[1].includes("old answer")).toBe(false);
  release.resolve();
  await lateCancel.promise;
  await f.runtime.prompt("after stale begin reply");
  expect(f.requests).toHaveLength(3);
  expect(f.requests[2].includes("old answer")).toBe(false);
  const old = f.calls.find(call => call.method === "contextStrategy.begin")!.params as { operationGeneration: number };
  expect(old.operationGeneration).toBe(1);
  const cancellations = f.calls.filter(call => call.method === "contextStrategy.cancel" && (call.params as { operationId: string }).operationId === oldOperation);
  expect(cancellations).toHaveLength(2);
  for (const call of cancellations) expect(call.params).toMatchObject(old);
});

it("bounds a missing cancel acknowledgement and suppresses fallback dispatch", async () => {
  const cancelled = deferred<void>(), release = deferred<void>();
  const f = await fixture(project, {}, method => {
    if (method === "contextStrategy.cancel") { cancelled.resolve(); return release.promise; }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = f.runtime.prompt("fence timeout");
  await cancelled.promise;
  await vi.advanceTimersByTimeAsync(TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS + 1);
  vi.useRealTimers();
  await pending;
  expect(f.requests).toHaveLength(0);
  release.resolve();
});

it("does not roll back disposable state already accepted by Host before cancellation", async () => {
  const entered = deferred<void>(), release = deferred<void>();
  let accepted = false;
  const f = await fixture(`async project(request, ctx) { await ctx.state.set("cache", "accepted"); return { operations: [] }; }`, {}, method => {
    if (method === "contextStrategy.write") { accepted = true; entered.resolve(); return release.promise; }
  });
  const pending = f.runtime.prompt("accepted cache boundary");
  await entered.promise;
  await f.runtime.abort();
  await pending;
  expect(accepted).toBe(true);
  expect(f.requests).toHaveLength(0);
  release.resolve();
});

it("protects the whole approved task through progress-stop recovery, a tool, and durable context rebuild", async () => {
  const f = await fixture(`project(request) { return { operations: request.entries.filter(e => e.removable).map(e => ({ kind: "omit", ids: [e.id] })) }; }`);
  vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
    f.requests.push(String(init?.body));
    const index = f.requests.length;
    if (index === 4) f.runtime.steer({ text: "continue this same approved task" }, "approved-task-turn", {
      id: "task-followup", role: "user", content: "continue this same approved task", createdAt: new Date().toISOString(),
    });
    const tool = index === 1 || index === 3 || index === 5;
    const delta = tool
      ? { role: "assistant", tool_calls: [{ index: 0, id: `task-transaction-${index}`, type: "function",
        function: { name: "ToolSearch", arguments: '{"query":"Read"}' } }] }
      : { role: "assistant", content: index === 2 ? "Staged YAML complete. Writing Owner Note now." : index === 4 ? "Second progress marker. More work remains." : "Implemented the approved plan." };
    return new Response(`data: ${JSON.stringify({ id: `reply-${index}`, choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const execution: PlanExecution = {
    id: "protected-task", proposalId: "proposal", sessionId: "fixture", kind: "plan",
    plan: "# Approved\n\nPreserve the CURRENT_TASK_CONTRACT and its transaction evidence.", title: "Approved task", question: "Proceed?",
    artifact: { relativePath: ".pi/plan/proposal.md", sha256: "fixture", sizeBytes: 80 }, targetPermissionMode: "auto", state: "running",
  };
  await f.runtime.executeApprovedPlan(execution, "approved-task-turn");
  expect(f.requests).toHaveLength(6);
  expect(f.requests[0].includes("old answer")).toBe(false);
  expect(f.requests[2].includes("progress_only_recovery")).toBe(true);
  expect(f.requests[5].includes("CURRENT_TASK_CONTRACT")).toBe(true);
  expect(f.requests[5].includes("task-transaction-1")).toBe(true);
  expect(f.requests[5].includes("task-transaction-3")).toBe(true);
  expect(f.requests[5].includes("Second progress marker")).toBe(true);
  expect(f.calls.filter(call => call.method === "contextStrategy.validate")).toHaveLength(6);
  await f.runtime.prompt("a genuinely new task");
  expect(f.requests).toHaveLength(7);
  expect(f.requests[6].includes("CURRENT_TASK_CONTRACT")).toBe(false);
});
it.each([undefined, "plugin:demo/notes", DEFAULT_CONTEXT_STRATEGY])("checks final legacy context budget only for selected strategies (%s)", async selected => {
  const f = await fixture(project, { provider: smallProvider, contextStrategy: selected }, undefined, undefined,
    `pi.on("context", () => ({ messages: [{ role: "user", content: "OVERSIZED_LEGACY_CONTEXT " + "x".repeat(200000), timestamp: 1 }] }));`);
  await f.runtime.prompt("live task");
  if (selected !== "plugin:demo/notes") {
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].includes("OVERSIZED_LEGACY_CONTEXT")).toBe(true);
  } else {
    expect(f.requests.some(wire => wire.includes("OVERSIZED_LEGACY_CONTEXT"))).toBe(false);
    expect(f.requests).toHaveLength(0);
    expect(f.calls.some(call => call.method === "session.appendCompaction")).toBe(false);
  }
});

it("preserves in-budget legacy context additions after selected strategy projection", async () => {
  const f = await fixture(project, { provider: smallProvider }, undefined, undefined,
    `pi.on("context", event => ({ messages: [...event.messages, { role: "user", content: "bounded legacy addition", timestamp: 1 }] }));`);
  await f.runtime.prompt("live task");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].includes("bounded legacy addition")).toBe(true);
  expect(f.requests[0].includes("live task")).toBe(true);
  expect(f.requests[0].includes("old answer")).toBe(false);
});

it("orders leases across runtime lifecycles and snapshots increasing operation generations on every RPC", async () => {
  const source = `async project(request, ctx) { await ctx.history.read(); await ctx.state.set("cache", "value"); return { operations: [] }; }`;
  const first = await fixture(source);
  await first.runtime.prompt("first operation");
  await first.runtime.prompt("second operation");
  await first.runtime.dispose();
  const second = await fixture(source);
  await second.runtime.prompt("new runtime");
  await second.runtime.dispose();
  type Identity = { leaseId: string; leaseGeneration: number; operationId?: string; operationGeneration?: number };
  const one = first.calls.filter(call => call.method.startsWith("contextStrategy."));
  const two = second.calls.filter(call => call.method.startsWith("contextStrategy."));
  const opened = one.find(call => call.method === "contextStrategy.open")!.params as Identity;
  const reopened = two.find(call => call.method === "contextStrategy.open")!.params as Identity;
  expect(Number.isSafeInteger(opened.leaseGeneration)).toBe(true);
  expect(reopened.leaseGeneration).toBeGreaterThan(opened.leaseGeneration);
  expect(reopened.leaseId).not.toBe(opened.leaseId);
  for (const calls of [one, two]) {
    const lease = calls.find(call => call.method === "contextStrategy.open")!.params as Identity;
    const begins = calls.filter(call => call.method === "contextStrategy.begin");
    expect(begins.map(call => (call.params as Identity).operationGeneration)).toEqual(calls === one ? [1, 2] : [1]);
    for (const call of calls) {
      expect(call.params).toMatchObject({ leaseId: lease.leaseId, leaseGeneration: lease.leaseGeneration });
      if (call.method === "contextStrategy.open" || call.method === "contextStrategy.close") {
        expect(call.params).not.toHaveProperty("operationGeneration");
      } else {
        const op = begins.find(begin => (begin.params as Identity).operationId === (call.params as Identity).operationId)!.params as Identity;
        expect(call.params).toMatchObject({ operationId: op.operationId, operationGeneration: op.operationGeneration });
      }
      expect(call.params).not.toHaveProperty("sourceGeneration");
    }
  }
});
