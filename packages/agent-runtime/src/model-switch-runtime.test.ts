import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, ContextCompactionRecord, UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function sse(model: string, tool: boolean | { name: string; args: Record<string, unknown> } = false, input = 10, cached = 0, text = `Completed by ${model}`): Response {
  const delta = tool ? { tool_calls: [{ index: 0, id: "read-once", type: "function", function: {
    name: tool === true ? "Bash" : tool.name, arguments: JSON.stringify(tool === true ? { command: "echo fixture" } : tool.args),
  } }] } : { content: text };
  return new Response(`data: ${JSON.stringify({ id: `reply-${model}`, object: "chat.completion.chunk", model,
    choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: input, completion_tokens: 4, total_tokens: input + 4, prompt_tokens_details: { cached_tokens: cached } },
  })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}
const provider = (modelId: string): RuntimeProviderConfig => ({
  id: `provider-${modelId}`, name: modelId, modelId, apiKey: `key-${modelId}`,
  baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"],
  headers: { "x-target": modelId },
});
function fixture(options: {
  mode?: "agent";
  appendSystem?: () => void;
  onEvent?: (event: AgentEventEnvelope) => void;
  first?: (body: Record<string, unknown>) => Promise<Response>;
  next?: (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;
  result?: string;
  toolRequest?: number;
  compaction?: boolean;
  history?: UiMessage[];
  settleWorktree?: () => Promise<void>;
  initial?: RuntimeProviderConfig;
  subagents?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagents"];
  pluginTools?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["pluginTools"];
  trustedExtensions?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["trustedExtensions"];
  onRequest?: (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;
  persist?: (checkpoint: ContextCompactionRecord) => Promise<void>;
} = {}) {
  const entered = barrier(); const release = barrier(); const retrying = barrier();
  const requests: { body: Record<string, unknown>; headers: Headers; url: string }[] = [];
  const events: AgentEventEnvelope[] = [];
  const checkpoints: ContextCompactionRecord[] = [];
  const bindings: string[][] = [];
  const bindingTargets: unknown[] = [];
  let tools = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ body, headers: new Headers(init?.headers), url: String(input) });
    if (options.onRequest) return options.onRequest(body, init?.signal);
    if (requests.length === 1 && options.first) return options.first(body);
    if (requests.length > 1 && options.next) return options.next(body, init?.signal);
    return sse(String(body.model), requests.length === (options.toolRequest ?? 1));
  });
  const runtime = new DesktopAgentRuntime({
    sessionId: "switch-session", mode: options.mode ?? "agent", provider: options.initial ?? provider("A"), history: options.history, subagents: options.subagents, pluginTools: options.pluginTools, thinkingLevel: "off",
    ...(options.settleWorktree ? { workspaceRoot: tmpdir() } : {}),
    trustedExtensions: options.trustedExtensions,
    compactionSettings: { enabled: options.compaction ?? false, reserveTokens: 0, keepRecentTokens: 0 },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "tools.fileBatchCapabilities") {
        return { version: 1, supported: false } as T;
      }
      if (method === "session.setCompactionProgress") return undefined as T;
      if (method === "session.appendMessage") {
        return undefined as T;
      }
      if (method === "backgroundJobs.capabilities") return { version: 1, supported: false } as T;
      if (method === "worktree.delegate.create") return {} as T;
      if (method === "worktree.delegate.settle" && options.settleWorktree) {
        await options.settleWorktree();
        return { settlement: { result: "retained" } } as T;
      }
      if (method === "session.appendCompaction") {
        const { compaction } = params as { compaction: ContextCompactionRecord };
        checkpoints.push(compaction);
        await options.persist?.(compaction);
        return undefined as T;
      }
      if (method === "tools.execute") {
        tools++; entered.resolve(); await release.promise;
        return { ok: true, content: [{ type: "text", text: options.result ?? "barrier-result-42" }] } as T;
      }
      throw new Error(`Unexpected host method ${method}`);
    } }, onEvent: event => {
      events.push(event);
      options.onEvent?.(event);
      if (event.event.type === "status" && event.event.status.activity?.phase === "retrying") retrying.resolve();
    }, onModelBindings: (ids, target) => { bindings.push(ids); bindingTargets.push(target); },
  });
  return { runtime, entered, release, retrying, requests, events, checkpoints, bindings, bindingTargets, tools: () => tools,
    select: (model: string, version = 1, binding = provider(model)) => runtime.queueModelSelection({
      turnId: "durable-turn", version, provider: binding, thinkingLevel: "off", fastMode: false,
    }),
    prompt: () => {
      const running = runtime.prompt("Read notes and finish", "user-1", "durable-turn");
      void running.then(() => entered.resolve(), () => entered.resolve());
      return running;
    },
  };
}

// Only external network and Host I/O are mocked. Pi and runtime wiring are real.
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("active task model selection", () => {
  it("keeps one tool result and durable turn, attributing real A and B replies and usage", async () => {
    const f = fixture();
    try {
      const running = f.prompt(); await f.entered.promise;
      if (!f.tools()) { await running; throw new Error(JSON.stringify(f.events.slice(-4))); }
      expect(f.select("B").state).toBe("queued");
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-B");
      expect(f.requests[1].headers.get("x-target")).toBe("B");
      expect(JSON.stringify(f.requests[1].body)).toContain("barrier-result-42");
      expect(f.tools()).toBe(1);
      const replies = f.events.flatMap(({ event }) => event.type === "message_end" && event.message.role === "assistant" ? [event.message.modelId] : []);
      expect(replies).toContain("A"); expect(replies).toContain("B");
      const usage = f.events.flatMap(({ event }) => event.type === "message_end" && event.message.usage ? [event.message.modelId] : []);
      expect(usage).toEqual(["A", "B"]);
      expect(f.events.filter(({ event }) => event.type === "message_end").every(event => event.turnId === "durable-turn")).toBe(true);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(true);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("uses queued larger B before A's failing post-tool checkpoint gate", async () => {
    const f = fixture({ initial: { ...provider("A"), modelConfig: {
      source: "generic", name: "A", baseUrl: "https://fixture.invalid/v1", reasoning: false,
      input: ["text"], contextWindow: 16_000, maxTokens: 1_024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } }, compaction: true, result: "Inventory record. ".repeat(3_400),
      next: body => body.model === "A"
        ? new Response('{"error":{"message":"A cannot checkpoint"}}', { status: 400 })
        : sse("B"),
    });
    try {
      const running = f.prompt(); await f.entered.promise;
      expect(f.tools()).toBe(1);
      f.select("B"); f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(JSON.stringify(f.requests[1].body)).toContain("Inventory record.");
      expect(f.tools()).toBe(1);
      expect(f.checkpoints).toHaveLength(0);
      expect(f.events.some(({ event }) => event.type === "error")).toBe(false);
      expect(f.events.filter(({ event }) => event.type === "message_end").every(event => event.turnId === "durable-turn")).toBe(true);
      expect(f.events.flatMap(({ event }) => event.type === "message_end" && event.message.usage ? [event.message.modelId] : [])).toEqual(["A", "B"]);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("uses latest accepted B to C selection without dispatching B", async () => {
    const f = fixture();
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B"); f.select("C", 2);
      expect(() => f.select("B", 1)).toThrow("Stale");
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "C"]);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("leaves a completed first request on A and issues no extra request for saved B", async () => {
    const started = barrier(); const release = barrier();
    const f = fixture({ first: async body => { started.resolve(); await release.promise; return sse(String(body.model)); } });
    try {
      const running = f.prompt(); await started.promise;
      f.select("B");
      expect(f.bindings.at(-1)).toEqual(["provider-A", "provider-B"]);
      release.resolve(); await running;
      expect(f.bindingTargets.at(-1)).toEqual({ turnId: "durable-turn", settled: true });
      expect(f.bindings.at(-1)).toEqual(["provider-A"]);
      expect(f.requests.map(request => request.body.model)).toEqual(["A"]);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(false);
    } finally { release.resolve(); await f.runtime.dispose(); }
  });
  it("keeps inner transport retries on A after B is queued", async () => {
    vi.useFakeTimers();
    const started = barrier(); const release = barrier();
    const f = fixture({ first: async () => { started.resolve(); await release.promise;
      return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { "retry-after": "0" } }); } });
    try {
      const running = f.prompt(); await started.promise;
      f.select("B"); release.resolve();
      await f.retrying.promise; await vi.runAllTimersAsync(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "A"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-A");
    } finally { release.resolve(); await f.runtime.dispose(); }
  });
  it("strips the target no-auth placeholder instead of reusing A's key", async () => {
    const f = fixture();
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, { ...provider("B"), authKind: "none", apiKey: "" });
      f.release.resolve(); await running;
      expect(f.requests[1].headers.has("authorization")).toBe(false);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("keeps outer agent.continue recovery on A, then applies pending B after its tool", async () => {
    vi.useFakeTimers();
    const started = barrier(); const failStream = barrier();
    const f = fixture({ toolRequest: 2, first: async () => {
      const chunk = `data: ${JSON.stringify({ id: "partial-A", object: "chat.completion.chunk", model: "A",
        choices: [{ index: 0, delta: { content: "partial from A" }, finish_reason: null }] })}\n\n`;
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({ async pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(chunk)); started.resolve(); }
        else { await failStream.promise; controller.error(new Error("terminated")); }
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const running = f.prompt(); await started.promise;
      f.select("B"); failStream.resolve();
      await f.retrying.promise; await vi.runAllTimersAsync();
      await f.entered.promise;
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "A", "B"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-A");
      expect(f.requests[1].headers.get("x-target")).toBe("A");
      expect(f.events.some(({ event }) => event.type === "status" && event.status.activity?.phase === "retrying")).toBe(true);
      expect(f.requests[2].headers.get("authorization")).toBe("Bearer key-B");
      expect(JSON.stringify(f.requests[2].body)).toContain("barrier-result-42");
      expect(f.tools()).toBe(1);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(true);
    } finally { failStream.resolve(); f.release.resolve(); await f.runtime.dispose(); vi.useRealTimers(); }
  });
  it("rejects a smaller target context before adapter dispatch when compression is disabled", async () => {
    const f = fixture({ result: "x".repeat(18000) });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, { ...provider("B"), modelConfig: { source: "generic", name: "small", baseUrl: "https://fixture.invalid/v1",
        reasoning: false, input: ["text"], contextWindow: 500, maxTokens: 100 } });
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A"]);
      expect(f.events.some(({ event }) => event.type === "error" && /CONTEXT_TOO_LARGE|context exceeds/.test(event.error.message))).toBe(true);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.isRunning && event.status.modelSwitch?.state === "failed" &&
        event.status.modelSwitch.modelId === "B" && event.status.modelSwitch.error === "CONTEXT_TOO_LARGE")).toBe(true);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  const small = (model: string) => ({ ...provider(model), modelConfig: {
    source: "generic" as const, name: model, baseUrl: "https://fixture.invalid/v1",
    reasoning: false, input: ["text" as const], contextWindow: 24_000, maxTokens: 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } });
  it.each([false, true])("keeps child A and restored delegation history while parent switches to B (checkpoint: %s)", async archive => {
    const childStarted = barrier(); const parentSwitched = barrier(); const parentFailed = barrier(); const releaseChild = barrier();
    let parentRequests = 0;
    const oldTask: UiMessage = {
      id: "archived-task-row", role: "tool", content: "Archived result", createdAt: "2026-12-01T00:00:00.000Z",
      toolCallId: "archived-task-call", toolName: "Task", toolArgs: { agent: "reader", task: "Archived inspection objective" },
      toolResult: { details: { delegationId: "archived-delegation", status: "completed" } },
    };
    const f = fixture({
      onEvent: ({ event }) => { if (event.type === "error") parentFailed.resolve(); },
      compaction: archive, result: archive ? "Inventory record. ".repeat(8_000) : undefined,
      // TaskList combines live delegates with receipts restored at startup.
      history: archive ? [oldTask] : undefined,
      subagents: [{ name: "reader", description: "Read sample files", tools: ["Read"],
        prompt: "Inspect the sample files and report.", source: "builtin" }],
      onRequest: async body => {
        if (body.model === "A" && !JSON.stringify(body.tools ?? []).includes('"name":"Task"') && JSON.stringify(body.messages).includes("Unique child inspection brief")) {
          childStarted.resolve(); await releaseChild.promise;
          return sse("A", false, 10, 0, "Child inspection completed.");
        }
        parentRequests++;
        if (parentRequests === 1) return sse("A", { name: "Task", args: { agent: "reader", task: "Unique child inspection brief" } });
        if (parentRequests === 2) return sse("A", true);
        if (archive && parentRequests === 3) return sse("B", false, 10, 0, "Checkpoint while the child is active.");
        if (archive && parentRequests === 4) {
          expect(f.checkpoints).toHaveLength(1);
          return sse("B", { name: "TaskList", args: { includeHistory: true } });
        }
        if (body.model === "B") parentSwitched.resolve();
        return sse(String(body.model));
      },
    });
    try {
      const running = f.prompt();
      await Promise.race([childStarted.promise, running.then(() => { throw new Error("Delegate did not start"); })]);
      await f.entered.promise;
      f.select("B", 1, archive ? small("B") : provider("B")); f.release.resolve();
      await Promise.race([parentSwitched.promise, parentFailed.promise]);
      expect(f.events.flatMap(({ event }) => event.type === "error" ? [event.error] : [])).toEqual([]);
      expect(f.requests.at(-1)?.body.model).toBe("B");
      expect(f.bindings.at(-1)).toEqual(expect.arrayContaining(["provider-A", "provider-B"]));
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-A");
      if (archive) {
        const messages = JSON.stringify(f.requests.at(-1)?.body.messages);
        expect(f.checkpoints).toHaveLength(1);
        const taskList = f.events.find(({ event }) => event.type === "tool_start" && event.toolName === "TaskList")?.event;
        const list = f.events.find(({ event }) => event.type === "tool_end" &&
          taskList?.type === "tool_start" && event.toolCallId === taskList.toolCallId)?.event;
        expect(list).toMatchObject({ type: "tool_end", isError: false, result: { details: {
          delegations: [
            { agent: "reader", modelId: "A", status: "running" },
            { agent: "reader", delegationId: "archived-delegation", status: "completed" },
          ],
        } } });
        expect(messages).toContain("archived-delegation");
        expect(messages).toContain("Checkpoint while the child is active.");
      }
      releaseChild.resolve(); await running;
      expect(f.requests.filter(request => request.body.model === "A")).toHaveLength(3);
      expect(f.bindings.at(-1)).not.toContain("provider-A");
    } finally { releaseChild.resolve(); f.release.resolve(); await f.runtime.dispose(); }
  });

  it("converts A's tool history for target Responses with OAuth, thinking and fast-mode options", async () => {
    const f = fixture({ next: () => new Response(`event: response.output_item.added\ndata: ${JSON.stringify({
      type: "response.output_item.added", output_index: 0, item: { id: "item-B", type: "message", role: "assistant", content: [], status: "in_progress" },
    })}\n\nevent: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item-B", output_index: 0, content_index: 0, delta: "B done" })}\n\nevent: response.completed\ndata: ${JSON.stringify({
      type: "response.completed", response: { id: "response-B", object: "response", status: "completed", output: [{ id: "item-B", type: "message", role: "assistant", content: [{ type: "output_text", text: "B done" }], status: "completed" }],
        usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 } },
    })}\n\n`, { headers: { "content-type": "text/event-stream" } }) });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.runtime.queueModelSelection({ turnId: "durable-turn", version: 1,
        provider: { ...provider("B"), apiStyle: "responses", authKind: "oauth", apiKey: "oauth-target",
          supportsReasoning: true, supportedThinkingLevels: ["off", "high"],
          modelConfig: { source: "generic", name: "B", baseUrl: "https://fixture.invalid/v1", reasoning: true,
            input: ["text"], contextWindow: 128_000, maxTokens: 4_096 } }, thinkingLevel: "high", fastMode: true });
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer oauth-target");
      expect(f.requests[1].body.reasoning).toMatchObject({ effort: "high" });
      expect(f.requests[1].body.service_tier).toBe("priority");
      expect(JSON.stringify(f.requests[1].body.input)).toContain("barrier-result-42");
      expect(JSON.stringify(f.requests[1].body.input)).toContain("function_call_output");
      expect(f.tools()).toBe(1);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("attributes target authorization rejection to B without replaying tools or A", async () => {
    const f = fixture({ next: () => new Response('{"error":{"message":"invalid API key"}}', { status: 401 }) });
    try {
      const running = f.prompt(); await f.entered.promise; f.select("B");
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.tools()).toBe(1);
      expect(f.events.some(({ event }) => event.type === "message_end" && event.message.role === "assistant" &&
        event.message.modelId === "B" && event.message.status === "error")).toBe(true);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
});

it.each([false, true])("isolates provider headers across A retry and B (mutating hook: %s)", async mutate => {
  vi.useFakeTimers();
  const root = await mkdtemp(join(tmpdir(), "pi-model-switch-headers-"));
  const entry = join(root, "extension.mjs");
  await writeFile(entry, `export default pi => pi.on("before_provider_headers", ({ headers }) => {
    ${mutate ? 'headers["x-extension-a"] = headers["x-gateway-a"];' : ""}
  });`);
  const retryEntered = barrier(), allowRetry = barrier();
  const f = fixture({ initial: { ...provider("A"), baseUrl: "http://127.0.0.1:9001/v1",
    headers: { "x-target": "A", "x-gateway-a": "only-A" } },
    first: async () => {
      retryEntered.resolve(); await allowRetry.promise;
      return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { "retry-after": "0" } });
    }, next: body => sse(String(body.model), body.model === "A"),
    trustedExtensions: [{ id: entry, entry, root, label: "Header fixture", source: "plugin" }],
  });
  try {
    await f.runtime.loadTrustedExtensions();
    const running = f.prompt(); await retryEntered.promise;
    f.select("B", 1, { ...provider("B"), baseUrl: "http://127.0.0.1:9002/v1" });
    allowRetry.resolve(); f.release.resolve();
    await f.retrying.promise; await vi.runAllTimersAsync(); await running;
    expect(f.requests.map(({ body }) => body.model)).toEqual(["A", "A", "B"]);
    const [, retry, next] = f.requests;
    expect(new URL(retry.url).port).toBe("9001");
    expect(retry.headers.get("authorization")).toBe("Bearer key-A");
    expect(retry.headers.get("x-gateway-a")).toBe("only-A");
    expect(retry.headers.get("x-target")).toBe("A");
    expect(retry.headers.get("x-extension-a")).toBe(mutate ? "only-A" : null);
    expect(new URL(next.url).port).toBe("9002");
    expect(next.headers.get("authorization")).toBe("Bearer key-B");
    expect(next.headers.get("x-target")).toBe("B");
    expect(next.headers.has("x-gateway-a")).toBe(false);
    expect(next.headers.has("x-extension-a")).toBe(false);
  } finally {
    allowRetry.resolve(); f.release.resolve(); await f.runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
