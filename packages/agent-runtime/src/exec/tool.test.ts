import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { createSessionExecTool } from "./session.js";
import { EXEC_LIMITS, type ExecDetails } from "./limits.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(execute?: AgentTool["execute"]) {
  const native = vi.fn<AgentTool["execute"]>(execute ?? (async () => ({ content: [{ type: "text", text: "native result" }], details: {} })));
  const before = vi.fn<Parameters<typeof createSessionExecTool>[0]["before"]>(async () => undefined);
  const after = vi.fn<Parameters<typeof createSessionExecTool>[0]["after"]>(async () => undefined);
  const onFailure = vi.fn();
  const allowed = vi.fn(() => true);
  const read: AgentTool = { name: "Read", label: "Read", description: "Read fixture", parameters: Type.Object({ path: Type.String() }), execute: native };
  const tools: AgentTool[] = [read, { ...read, name: "Write" }];
  const tool = createSessionExecTool({
    tools: () => tools, context: () => ({ systemPrompt: "fixture", messages: [], tools }),
    model: () => ({ api: "openai-responses", provider: "openai", id: "fixture", name: "Fixture", baseUrl: "http://offline.invalid/v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }),
    allowed, before, after, onFailure,
  });
  const run = (code: string, signal?: AbortSignal, onUpdate?: Parameters<AgentTool["execute"]>[3]) => tool.execute("fixture-exec", { code }, signal, onUpdate);
  return { run, native, before, after, onFailure, allowed, tools };
}

function output(result: AgentToolResult<unknown>) {
  return result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

describe("isolated exec read orchestration", () => {
  it("exposes only active reads and preserves native schemas and extension results", async () => {
    const f = fixture();
    f.after.mockResolvedValue({ content: [{ type: "text", text: "extension result" }] });
    const result = await f.run('text(ALL_TOOLS.map(t => t.name)); text(await describeTool("Read")); text(await tools.Read({path:"a.txt"}));');
    expect(output(result)).toContain('"Read"');
    expect(output(result)).not.toContain('"Write"');
    expect(output(result)).toContain('"path"');
    expect(output(result)).toContain("extension result");
    expect(f.before).toHaveBeenCalledWith(expect.objectContaining({ args: { path: "a.txt" } }));
    expect(f.after).toHaveBeenCalledWith(expect.objectContaining({ isError: false }));
    expect(result.details).toMatchObject({ status: "completed", complete: true, calls: [{ status: "ok", arguments: { path: "a.txt" }, durationMs: expect.any(Number) }] });
  });

  it.each(['await tools.Write({path:"a"})', 'await tools.exec({code:"return 1"})', 'await describeTool("Write")', 'await tools.Read({})'])("rejects unavailable capabilities or invalid arguments: %s", async (code) => {
    const f = fixture();
    expect((await f.run(code)).details).toMatchObject({ status: "failed" });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.onFailure).toHaveBeenCalledWith("fixture-exec");
  });

  it("preserves extension denials and host errors through Promise.allSettled", async () => {
    const f = fixture(async () => { throw new Error("TOOL_DENIED: outside workspace"); });
    f.before.mockResolvedValueOnce({ block: true, reason: "extension denied" });
    const result = await f.run('text(await Promise.allSettled([tools.Read({path:"a"}), tools.Read({path:"b"})]));');
    expect(output(result)).toContain("extension denied");
    expect(output(result)).toContain("TOOL_DENIED");
    expect(result.details).toMatchObject({ status: "completed", calls: [{ status: "error" }, { status: "error" }] });
  });

  it("rechecks session authorization after an awaited hook", async () => {
    const f = fixture();
    f.before.mockImplementation(async () => { f.allowed.mockReturnValue(false); return undefined; });
    expect((await f.run('await tools.Read({path:"a"});')).details).toMatchObject({ status: "failed" });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("propagates termination even when the script fails", async () => {
    const f = fixture();
    f.after.mockResolvedValue({ terminate: true, isError: true });
    expect(await f.run('await tools.Read({path:"a"});')).toMatchObject({ terminate: true, details: { status: "failed" } });
  });

  it("limits concurrency and drains queued and running reads before acknowledging abort", async () => {
    const started = deferred();
    const allIssued = deferred();
    const aborted = deferred();
    const cleanup = deferred();
    let active = 0;
    const f = fixture(async (_id, _args, signal) => {
      active++;
      if (active === EXEC_LIMITS.maxConcurrentCalls) started.resolve();
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => { aborted.resolve(); resolve(); }, { once: true }));
      await cleanup.promise;
      return { content: [], details: {} };
    });
    const controller = new AbortController();
    const running = f.run('await Promise.all(Array.from({length:12}, (_,i) => tools.Read({path:String(i)})));', controller.signal, (partial) => {
      if ((partial.details as ExecDetails).calls.length === 12) allIssued.resolve();
    });
    let settled = false;
    void running.then(() => { settled = true; });
    try {
      await started.promise;
      await allIssued.promise;
      expect(active).toBe(8);
      controller.abort();
      await aborted.promise;
      expect(settled).toBe(false);
    } finally { controller.abort(); cleanup.resolve(); }
    expect((await running).details).toMatchObject({ status: "failed", complete: true, calls: Array.from({ length: 12 }, () => ({ status: "cancelled" })) });
    expect(active).toBe(8);
  });

  it("cancels and drains calls left unawaited by the script", async () => {
    const cleanup = deferred();
    const aborted = deferred();
    const f = fixture(async (_id, _args, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => { aborted.resolve(); resolve(); }, { once: true }));
      await cleanup.promise;
      return { content: [], details: {} };
    });
    const running = f.run('tools.Read({path:"a"}); return "done";');
    try { await aborted.promise; } finally { cleanup.resolve(); }
    expect((await running).details).toMatchObject({ complete: true, calls: [{ status: "cancelled" }] });
  });

  it("enforces the nested call budget", async () => {
    const f = fixture();
    const result = await f.run('const results = await Promise.allSettled(Array.from({length:33}, () => tools.Read({path:"a"}))); text(results.map(r => r.status === "rejected" ? r.reason.message : r.value));');
    expect(f.native).toHaveBeenCalledTimes(32);
    expect(output(result)).toContain("at most 32");
  });

  it.each(["process", "require", "fetch", "setTimeout"])("does not expose %s", async (name) => {
    expect(output(await fixture().run(`text(typeof ${name});`))).toContain("undefined");
  });

  it("interrupts CPU loops and leaves the next execution usable", async () => {
    const f = fixture();
    expect((await f.run('// @options: {"timeout_ms":100}\nwhile(true) {}')).details).toMatchObject({ status: "failed", errorKind: "timeout" });
    expect(output(await f.run("return 42;"))).toContain("42");
  });

  it.each(['for(let i=0;i<10000;i++) text("a");', 'text("a".repeat(100000));', 'return "a".repeat(100000);'])("bounds output before it can accumulate in the sidecar", async (code) => {
    const result = await fixture().run(code);
    expect(result.details).toMatchObject({ status: "failed", errorKind: "sandbox" });
    expect(output(result).length).toBeLessThan(66_000);
  });

  it.each([0, 10])("truncates output according to the requested budget of %s tokens", async (maxOutputTokens) => {
    const result = await fixture().run(`// @options: {"max_output_tokens":${maxOutputTokens}}\ntext("a".repeat(100));`);
    expect(result.details).toMatchObject({ status: "completed", truncated: true });
    expect(output(result)).toContain("output truncated");
  });

  it("counts workers until exit and recovers capacity after settlement", async () => {
    const bothStarted = deferred();
    const release = deferred();
    let count = 0;
    const f = fixture(async () => {
      if (++count === 2) bothStarted.resolve();
      await release.promise;
      return { content: [], details: {} };
    });
    const first = f.run('await tools.Read({path:"a"});');
    const second = f.run('await tools.Read({path:"b"});');
    try {
      await bothStarted.promise;
      expect(output(await f.run("return 3;"))).toContain("capacity is busy");
    } finally { release.resolve(); await Promise.all([first, second]); }
    expect((await f.run("return 4;")).details).toMatchObject({ status: "completed" });
  });
});
