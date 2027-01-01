import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { MessageEntry } from "./pi-runtime-types.js";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentEventEnvelope, ContextCompactionRecord, UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, type DelegationRecord } from "./runtime.js";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import { genericModelConfig } from "./model-capabilities.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { restoreDelegateContext, rebuildChainsFromTranscript } from "./delegation-history.js";
import { buildProviderModel } from "./provider-binding.js";
import { publicDelegateResult } from "./delegate-context.js";
import { Type } from "typebox";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const provider = (modelId = "child", window = 32_000): RuntimeProviderConfig => ({
  id: "fixture", name: "Fixture", modelId, apiKey: "fixture-only", authKind: "api_key_and_base_url",
  baseUrl: "https://fixture.invalid/v1", apiStyle: "openai-chat", supportsReasoning: false,
  supportedThinkingLevels: ["off"], modelConfig: { ...genericModelConfig(modelId, "https://fixture.invalid/v1"),
    contextWindow: window, maxTokens: 4_000 },
});
function response(text: string, tool?: { id: string; name: string; args?: unknown }): Response {
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: tool.id, type: "function",
    function: { name: tool.name, arguments: JSON.stringify(tool.args ?? {}) } }] } : { role: "assistant", content: text };
  return new Response([
    { delta, finish_reason: null }, { delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
  ].map((choice) => `data: ${JSON.stringify({ id: "fixture", model: "child", choices: [{ index: 0, ...choice }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
}
type Request = { model: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };
const summaryRequest = (request: Request) => JSON.stringify(request.messages).includes("context summarization assistant");
const definition = { name: "explorer", description: "Explore", tools: ["Read"], prompt: "Finish the delegated work.", source: "builtin" as const,
  model: { providerId: "fixture", modelId: "child" } };
const fixtures: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of fixtures.splice(0)) await cleanup(); vi.restoreAllMocks(); });

async function runtimeFixture(options: {
  cache?: boolean; history?: UiMessage[]; resume?: string; taskCallId?: string;
  summary?: (request: Request) => Promise<Response>;
  append?: (row: UiMessage) => Promise<void>;
  canonical?: (id: string) => Promise<UiMessage | undefined>;
  child?: (request: Request, index: number) => Promise<Response>;
} = {}) {
  const events: AgentEventEnvelope[] = [], requests: Request[] = [], summaries: Request[] = [];
  const stored = new Map<string, UiMessage>();
  let reads = 0;
  const call = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    if (method === "session.getMessage") return { message: await options.canonical?.((params as { messageId: string }).messageId) };
    if (method === "tools.execute") {
      reads++;
      return { ok: true, content: "fixture evidence " + "x".repeat(reads === 1 ? 58_000 : reads === 2 ? 3_000 : 2_000) };
    }
    if (method === "session.appendMessage") {
      const row = structuredClone((params as { message: UiMessage }).message);
      await options.append?.(row);
      stored.set(row.id, row);
    }
    return undefined;
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as Request;
    if (summaryRequest(request)) { summaries.push(request); return options.summary?.(request) ?? response("Durable child summary with references."); }
    requests.push(request);
    if (options.child) return options.child(request, requests.length);
    return requests.length <= 12 ? response("", { id: "read-" + requests.length, name: "Read", args: { path: "fixture.txt" } }) : response("Child finished.");
  });
  const runtime = new DesktopAgentRuntime({
    host: { call: async <T = unknown>(method: string, params?: unknown) => await call(method, params) as T, onNotification: () => () => {} }, sessionId: "up12", mode: "agent", provider: provider("parent", 256_000),
    thinkingLevel: "off", history: options.history,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: [definition], subagentProviders: { "fixture/child": provider() },
    onEvent: (event) => events.push(event),
  });
  const internal = runtime as unknown as { agent: Agent; delegations: Map<string, DelegationRecord>;
    fullEntries: MessageEntry[]; activeCompaction?: ContextCompactionRecord; transcriptHistory: UiMessage[] };
  let parentRequests = 0;
  const driver: NonNullable<Agent["streamFunction"]> = (_model, context) => {
    parentRequests++;
    expect(JSON.stringify(context)).not.toContain("delegateContext");
    expect(JSON.stringify(context)).not.toContain("Durable child summary");
    const content: AssistantMessage["content"] = parentRequests === 1
      ? [{ type: "toolCall", id: options.taskCallId ?? (options.resume ? "resume-task" : "task"), name: "Task", arguments: {
        agent: "explorer", task: options.resume ? "Resume this child once." : "Explore fixture once.", ...(options.resume ? { resume: options.resume } : {}),
      } }] : [{ type: "text", text: "Parent continued independently." }];
    const message: AssistantMessage = { role: "assistant", api: "openai-completions", provider: "fixture", model: "parent",
      content, stopReason: parentRequests === 1 ? "toolUse" : "stop", timestamp: Date.now(), usage };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message }); stream.end(); });
    return stream;
  };
  internal.agent.streamFunction = driver;
  // Preserve production binding/capture while controlling cache policy at its real external request seam.
  if (options.cache === false) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      // Cache disabling is supplied through the child request options below in standalone tests.
      return originalFetch(url, init);
    };
  }
  fixtures.push(async () => { await runtime.abort(); await runtime.dispose(); });
  const start = async () => {
    const result = await runtime.prompt("Delegate this work", undefined, options.resume ? "resume-turn" : "turn");
    // Background delegates outlive a naturally ended parent turn.
    await vi.waitFor(() => {
      for (const record of internal.delegations.values()) expect(record.status).not.toBe("running");
    });
    return result;
  };
  return { runtime, internal, events, requests, summaries, call, stored, start, reads: () => reads, parentRequests: () => parentRequests };
}

async function standalone(options: {
  cache?: boolean; summary?: (request: Request) => Promise<Response>; signal?: AbortSignal;
  persist?: SubagentRunOptions["persistCheckpoint"]; installed?: () => void;
  progress?: SubagentRunOptions["onCompactionProgress"];
  firstWindow?: number; fallback?: boolean;
} = {}) {
  const requests: Request[] = [], summaries: Request[] = [], checkpoints: ContextCompactionRecord[] = [];
  let reads = 0, changes = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as Request;
    if (summaryRequest(request)) { summaries.push(request); return options.summary?.(request) ?? response("Verbatim child summary."); }
    requests.push(request);
    if (options.fallback && request.model === "child" && requests.length === 3) return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
    return requests.length <= (options.fallback ? 3 : 12)
      ? response("", { id: "read-" + requests.length, name: "Read", args: { path: "fixture.txt" } }) : response("Child finished.");
  });
  const tool: AgentTool = { name: "Read", label: "Read", description: "Read fixture", parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({ content: [{ type: "text", text: "original evidence " + "x".repeat(++reads === 1 ? 58_000 : reads === 2 ? 3_000 : 2_000) }], details: {} }) };
  const events: AgentEventEnvelope[] = [];
  const run = new SubagentRun({ definition, sessionId: "up12", parentToolCallId: "standalone", task: "Explore once.",
    systemPrompt: "Finish", provider: provider("child", options.firstWindow), thinkingLevel: "off", tools: [tool],
    onEvent: (event) => events.push(event), signal: options.signal,
    requestOptions: (_context, opts) => ({ ...opts, cacheRetention: options.cache === false ? "none" : "long" }),
    persistCheckpoint: async (checkpoint, signal) => { await options.persist?.(checkpoint, signal); checkpoints.push(checkpoint); },
    onCompactionProgress: options.progress,
    onCheckpointInstalled: options.installed,
    ...(options.fallback ? { fallbackModels: [{ key: "fixture/small", provider: provider("small", 24_000) }], onModelChange: () => { changes++; } } : {}),
  });
  return { run, requests, summaries, checkpoints, events, reads: () => reads, changes: () => changes };
}

describe("UP12 real child context lifecycle", () => {
  function resumedHistory() {
    const receipt: UiMessage = { id: "up12:old-task", role: "tool", content: "completed", createdAt: "2026-10-01T00:00:00Z",
      toolName: "Task", toolCallId: "old-task", toolArgs: { agent: "explorer", task: "Original goal" }, toolStatus: "success",
      toolResult: { details: { delegationId: "root", status: "completed", modelId: "child" } } };
    const row: UiMessage = { id: "up12:evidence", role: "assistant", content: "Full canonical evidence", createdAt: "2026-10-01T00:00:01Z",
      parentToolCallId: "old-task", agentName: "explorer", status: "complete" };
    const checkpoint: ContextCompactionRecord = { id: "saved", summary: "Saved canonical summary", tokensBefore: 10,
      throughMessageId: "old-task:assistant:evidence", createdAt: "2026-10-01T00:00:02Z", details: { generation: 7 } };
    receipt.toolResult = { details: { ...(receipt.toolResult as { details: object }).details,
      delegateContext: { version: 1, delegateSessionId: "root", checkpoint } } };
    const history = structuredClone([receipt, row]);
    history[0].displayTruncated = true;
    history[0].toolResult = { details: { delegationId: "root", status: "completed", modelId: "child" } };
    history[1].displayTruncated = true; history[1].content = "preview";
    history.push({ id: "unrelated", role: "assistant", content: "unrelated preview", displayTruncated: true,
      createdAt: row.createdAt, parentToolCallId: "sibling", agentName: "explorer" });
    return { history, receipt, row, checkpoint };
  }

  it.each([false, true])("hydrates only the selected chain's canonical rows (empty summary=%s)", async (empty) => {
    const h = resumedHistory();
    if (empty) h.checkpoint.summary = "";
    const canonical = new Map([h.receipt, h.row].map((row) => [row.id, row]));
    const f = await runtimeFixture({ history: h.history, resume: "root", canonical: async (id) => canonical.get(id),
      child: async () => response("Resumed canonical child.") });
    await f.start(); await f.runtime.waitForSettlement();
    expect([...f.internal.delegations.values()][0]?.status).toBe("completed");
    expect(f.requests).toHaveLength(1);
    const reads = f.call.mock.calls.filter(([method]) => method === "session.getMessage");
    expect(reads.map(([, params]) => params)).toEqual([
      { id: "up12", messageId: h.receipt.id }, { id: "up12", messageId: h.row.id },
    ]);
    if (!empty) expect(JSON.stringify(f.requests[0])).toContain("Saved canonical summary");
  });

  it.each(["missing", "wrong-chain", "read-failure", "malformed-checkpoint"])("rejects %s canonical restoration without launching a child", async (failure) => {
    const h = resumedHistory();
    const f = await runtimeFixture({ history: h.history, resume: "root", canonical: async (id) => {
      if (failure === "read-failure") throw new Error("canonical read failed");
      if (failure === "missing") return undefined;
      if (failure === "malformed-checkpoint" && id === h.receipt.id) return { ...h.receipt,
        toolResult: { details: { delegationId: "root", status: "completed", delegateContext: null } } };
      if (id === h.receipt.id) return { ...h.receipt, toolResult: { details: { delegationId: "foreign", status: "completed" } } };
      return h.row;
    } });
    await f.start(); await f.runtime.waitForSettlement();
    expect(f.requests).toHaveLength(0);
    expect(f.internal.delegations.size).toBe(0);
    expect(JSON.stringify(f.events)).toContain("Unable to restore delegate context");
  });

  it("does not register a resumed child when Stop lands during canonical hydration", async () => {
    const h = resumedHistory(), entered = deferred<void>(), release = deferred<void>();
    const f = await runtimeFixture({ history: h.history, resume: "root", canonical: async (id) => {
      entered.resolve(); await release.promise; return id === h.receipt.id ? h.receipt : h.row;
    } });
    const done = f.start();
    await entered.promise;
    await f.runtime.abort(); release.resolve();
    await done; await f.runtime.waitForSettlement();
    expect(f.requests).toHaveLength(0);
    expect(f.internal.delegations.size).toBe(0);
  });

  it("canonically reconstructs a settled whitespace resume before resuming its new handle", async () => {
    const h = resumedHistory();
    const first = await runtimeFixture({ history: [h.receipt, h.row], resume: " root ", taskCallId: "run-b",
      child: async () => response("Run B preserved evidence.") });
    await first.start(); await first.runtime.waitForSettlement();
    const runB = [...first.internal.delegations.values()][0];
    expect(runB?.status).toBe("completed");
    const history = structuredClone(first.internal.transcriptHistory);
    const receiptB = history.find((row) => row.toolName === "Task" && row.toolCallId === "run-b")!;
    expect(receiptB.toolArgs).toMatchObject({ resume: " root " });
    expect(receiptB.toolResult).toMatchObject({ details: { resumedFrom: "root", delegationId: runB.delegationId } });
    for (const row of history) if (!row.id.startsWith("up12:")) row.id = "up12:" + row.id;
    const canonicalB = structuredClone(receiptB);
    receiptB.displayTruncated = true;
    await first.runtime.dispose(); vi.restoreAllMocks();
    const next = await runtimeFixture({ history, resume: runB.delegationId, taskCallId: "run-c",
      canonical: async (id) => id === canonicalB.id ? canonicalB : undefined,
      child: async () => response("Run C completed.") });
    await next.start(); await next.runtime.waitForSettlement();
    expect(next.call.mock.calls.filter(([method]) => method === "session.getMessage")).toEqual([
      ["session.getMessage", { id: "up12", messageId: canonicalB.id }],
    ]);
    expect([...next.internal.delegations.values()][0]?.status).toBe("completed");
    expect(next.requests).toHaveLength(1);
    expect(JSON.stringify(next.requests[0])).toContain("Run B preserved evidence.");
    expect(JSON.stringify(next.requests[0])).toContain("Saved canonical summary");
    expect(canonicalB.toolArgs).toMatchObject({ resume: " root " });
    expect(next.internal.transcriptHistory.find((row) => row.id === canonicalB.id)?.toolArgs).toEqual(canonicalB.toolArgs);
  });

  it("restores later runs that deliberately resume the original handle again", async () => {
    const h = resumedHistory();
    const history = [h.receipt, h.row];
    for (const [id, call] of [["second", "second-call"], ["third", "third-call"]]) {
      history.push({ id: "up12:" + call, role: "tool", toolName: "Task", toolCallId: call,
        toolArgs: { agent: "explorer", task: "Continue " + id, resume: "root" }, toolStatus: "success", content: "done",
        createdAt: "2026-10-01T00:00:03Z", toolResult: { details: { delegationId: id, resumedFrom: "root", status: "completed", modelId: "child" } } });
      history.push({ id: "up12:" + id, role: "assistant", content: "Finished " + id, parentToolCallId: call, agentName: "explorer",
        createdAt: "2026-10-01T00:00:04Z", status: "complete" });
    }
    const f = await runtimeFixture({ history, resume: "root", child: async () => response("Fourth run completed.") });
    await f.start(); await f.runtime.waitForSettlement();
    expect([...f.internal.delegations.values()][0]?.status).toBe("completed");
    expect(JSON.stringify(f.requests[0])).toContain("Continue second");
    expect(JSON.stringify(f.requests[0])).toContain("Continue third");
  });

  it("inherits checkpoint generation across a resumed run that compacts again", async () => {
    const h = resumedHistory();
    const f = await runtimeFixture({ history: [h.receipt, h.row], resume: "root" });
    await f.start(); await f.runtime.waitForSettlement();
    expect([...f.internal.delegations.values()][0]?.result?.error).toBeUndefined();
    const row = f.stored.get("resume-task")!;
    const checkpoint = (row.toolResult as { details: { delegateContext: { checkpoint: ContextCompactionRecord } } }).details.delegateContext.checkpoint;
    expect((checkpoint.details as { generation: number }).generation).toBeGreaterThan(7);
  });

  it.each([true, false])("compacts a long tool loop with shared strategy (cache=%s) and retains each execution once", async (cache) => {
    const f = await standalone({ cache });
    const result = await f.run.run();
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Child finished.");
    expect(f.reads()).toBe(12);
    expect(f.checkpoints.length).toBeGreaterThan(0);
    expect(f.checkpoints[0].details).toMatchObject({ summaryRequestMode: cache ? "cached_suffix" : "text_fallback", generation: 1 });
    expect(f.checkpoints[0].throughMessageId).toMatch(/^standalone:(tool|assistant):/);
    expect(f.events.every((event) => event.parentToolCallId === "standalone")).toBe(true);
    expect(f.events.some(({ event }) => event.type === "compaction_end" || event.type === "agent_end")).toBe(false);
  });

  it("persists the original Task privately, leaves main context intact, and resumes a JSON-restored checkpoint", async () => {
    const f = await runtimeFixture();
    await f.start(); await f.runtime.waitForSettlement();
    const record = [...f.internal.delegations.values()][0];
    expect(record.result?.error).toBeUndefined();
    expect(record.status).toBe("completed");
    const carrier = f.stored.get("task")!;
    expect(carrier).toBeDefined();
    const metadata = (carrier.toolResult as { details: { delegateContext: { checkpoint: ContextCompactionRecord } } }).details.delegateContext;
    const snapshots = f.events.flatMap(({ event }) => event.type === "message_end" && event.message.toolName === "Task"
      ? [(event.message.toolResult as { details: { delegateCompactions?: { phase?: string; generation: number }[] } }).details.delegateCompactions] : []);
    expect(snapshots.some(marks => marks?.some(mark => mark.phase === "running"))).toBe(true);
    expect(snapshots.some(marks => marks?.some(mark => !mark.phase && mark.generation === 1))).toBe(true);
    expect(f.events.some(({ event }) => event.type === "compaction_start" || event.type === "compaction_end")).toBe(false);
    expect(metadata.checkpoint.summary).toContain("Durable child summary");
    expect(carrier.content).not.toContain("delegateContext");
    expect(f.internal.activeCompaction).toBeUndefined();
    expect(f.call.mock.calls.some(([method]) => method === "session.appendCompaction")).toBe(false);
    expect(JSON.stringify(f.internal.fullEntries)).not.toContain("fixture evidence");
    expect(f.reads()).toBe(12);
    const receipt = f.internal.transcriptHistory.find((row) => row.toolName === "Task")!;
    expect(receipt.content).not.toContain("delegateContext");
    expect(receipt.content).not.toContain("delegateCompactions");
    expect(JSON.stringify(publicDelegateResult(receipt.toolResult))).not.toContain("delegateCompactions");
    expect(JSON.stringify(publicDelegateResult(receipt.toolResult))).not.toContain("delegateContext");
    const history = JSON.parse(JSON.stringify(f.internal.transcriptHistory)) as UiMessage[];
    // Host adds the known session prefix; internal checkpoint ids remain stable.
    for (const row of history) row.id = "up12:" + row.id;
    const chain = rebuildChainsFromTranscript(history)[0];
    const restored = restoreDelegateContext({ transcript: history, chain, provider: provider(), model: buildProviderModel(provider()), sessionId: "up12" });
    expect(restored?.checkpoint?.id).toBe(metadata.checkpoint.id);
    await f.runtime.dispose();
    vi.restoreAllMocks();
    const resumed = await runtimeFixture({ history, resume: record.delegationId,
      child: async () => response("Resumed child finished.") });
    await resumed.start(); await resumed.runtime.waitForSettlement();
    expect([...resumed.internal.delegations.values()][0].status).toBe("completed");
    expect(resumed.requests).toHaveLength(1);
    const replay = JSON.stringify(resumed.requests[0]);
    expect(replay).toContain("Durable child summary");
    expect(replay.match(/Resume this child once\./g)).toHaveLength(1);
    expect(replay).not.toContain("delegateContext");
  });

  it("releases Stop while a background summary ignores abort without late checkpoint installation", async () => {
    const entered = deferred<void>(), release = deferred<void>();
    const controller = new AbortController();
    let installed = 0, settled = false;
    const phases: (string | undefined)[] = [];
    const f = await standalone({ signal: controller.signal, progress: marks => phases.push(marks.at(-1)?.phase),
      installed: () => installed++, summary: async () => {
        entered.resolve(); await release.promise; return response("Late old summary");
      } });
    const done = f.run.run().then((result) => { settled = true; return result; });
    try {
      await entered.promise;
      controller.abort();
      await Promise.resolve(); await Promise.resolve();
      expect((await done).status).toBe("aborted");
      expect(settled).toBe(true);
      expect(phases.at(-1)).toBe("interrupted");
      release.resolve();
      expect(installed).toBe(0);
      expect(f.checkpoints).toHaveLength(0);
      const count = f.requests.length;
      await Promise.resolve(); expect(f.requests).toHaveLength(count);
    } finally { controller.abort(); release.resolve(); await done; }
  });

  it("joins a checkpoint append during Stop and never activates the acknowledged late write", async () => {
    const entered = deferred<void>(), release = deferred<void>();
    const controller = new AbortController();
    let installed = 0, settled = false;
    const f = await standalone({ signal: controller.signal, installed: () => installed++, persist: async () => {
      entered.resolve(); await release.promise;
    } });
    const done = f.run.run().then((result) => { settled = true; return result; });
    try {
      await entered.promise; controller.abort();
      await Promise.resolve(); await Promise.resolve();
      expect(settled).toBe(false);
      const count = f.requests.length;
      release.resolve();
      expect((await done).status).toBe("aborted");
      expect(installed).toBe(0);
      expect(f.requests).toHaveLength(count);
    } finally { controller.abort(); release.resolve(); await done; }
  });

  it("re-guards a smaller fallback without replaying completed tools", async () => {
    const f = await standalone({ firstWindow: 64_000, fallback: true });
    const result = await f.run.run();
    expect(result.status).toBe("completed");
    expect(result.modelId).toBe("small");
    expect(f.changes()).toBe(1);
    expect(f.reads()).toBe(2);
    expect(f.checkpoints.length).toBeGreaterThan(0);
    expect(f.checkpoints[0].modelId).toBe("small");
    expect(f.requests.at(-1)?.model).toBe("small");
    expect(JSON.stringify(f.requests.at(-1))).toContain("Verbatim child summary");
  });
});
