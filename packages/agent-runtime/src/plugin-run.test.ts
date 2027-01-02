import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Tool, type Usage } from "@earendil-works/pi-ai";
import { IsolatedPluginRun } from "./plugin-run.js";
import { RUN_LIMITS, validateRunStart, type RunEvent, type RunStart } from "./plugin-run-protocol.js";
import type { RunStream } from "./plugin-run-model.js";

const provider = { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture", apiStyle: "chat_completions",
  baseUrl: "http://offline.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off" as const] };
const read: Tool = { name: "Read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };
const edit: Tool = { name: "Edit", description: "Line-number Edit", parameters: { type: "object", properties: { path: { type: "string" }, tag: { type: "string" }, ops: { type: "string" } }, required: ["path", "tag", "ops"] } };
const usage = (input = 2, output = 1): Usage => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
function start(patch: Partial<RunStart["input"]> = {}, tools: Tool[] = []): RunStart {
  return { type: "start", runId: "run-fixture", provider, thinkingLevel: "off", tools,
    input: { modelKey: "fixture/fixture", permissionMode: "acceptEdits", messages: [{ role: "user", content: "Work" }], tools: tools.map(t => t.name) as RunStart["input"]["tools"], ...patch } };
}
function answer(content: AssistantMessage["content"], counters = usage()): AssistantMessage {
  return { role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture", usage: counters,
    stopReason: content.some(c => c.type === "toolCall") ? "toolUse" : "stop", timestamp: 1 };
}
function fixture(replies: AssistantMessage[], onRequest?: (context: Context, index: number) => void): RunStream {
  let index = 0;
  return (_model, context, options) => {
    onRequest?.(structuredClone(context), index);
    const response = replies[Math.min(index++, replies.length - 1)];
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (options.signal?.aborted) { stream.push({ type: "error", reason: "aborted", error: { ...response, stopReason: "aborted" } }); return; }
      stream.push({ type: "start", partial: response });
      for (const [contentIndex, block] of response.content.entries()) {
        if (block.type === "text") stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: response });
      }
      stream.push({ type: "done", reason: response.stopReason === "toolUse" ? "toolUse" : "stop", message: response });
    });
    return stream;
  };
}
const toolCall = (name = "Read", id = "call-read", args: Record<string, string> = { path: "file.ts" }) => ({ type: "toolCall" as const, id, name, arguments: args });
const done = answer([{ type: "text", text: "Done" }]);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("isolated plugin agent loop", () => {
  it("preserves exact user/assistant roles and native Read -> line Edit -> final tool pairing", async () => {
    const contexts: Context[] = [];
    const executeTool = vi.fn(async (_id: string, name: string) => ({ ok: true, content: name === "Read" ? "[file.ts#ABCD]\n1:before" : "saved" }));
    const run = new IsolatedPluginRun({ start: start({ system: "Explicit system", messages: [
      { role: "assistant", content: "Earlier assistant" }, { role: "user", content: "First user" }, { role: "user", content: "Second user" },
    ] }, [read, edit]), executeTool, stream: fixture([
      answer([toolCall()]), answer([toolCall("Edit", "call-edit", { path: "file.ts", tag: "ABCD", ops: "PUT 1.=1:\n+after" })]), done,
    ], context => contexts.push(context)) });
    const result = await run.run();
    expect(result).toMatchObject({ stopReason: "completed", turns: 3, toolCalls: 2, text: "Done",
      usage: { inputTokens: 6, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false } });
    expect(contexts[0].messages.map(m => m.role)).toEqual(["assistant", "user", "user"]);
    expect(contexts[0].tools?.map(t => t.name)).toEqual(["Read", "Edit"]);
    expect(contexts[2].messages.map(m => m.role)).toEqual(["assistant", "user", "user", "assistant", "toolResult", "assistant", "toolResult"]);
    expect(contexts[2].messages[4]).toMatchObject({ toolCallId: "call-read", content: [{ text: "[file.ts#ABCD]\n1:before" }] });
    expect(executeTool.mock.calls[1][1]).toBe("Edit");
    expect(contexts[0].systemPrompt).toContain("Explicit system");
    expect(contexts[0].systemPrompt).not.toContain("memory");
  });

  it("pauses before the first model and resumes the boundary", async () => {
    const requested = vi.fn();
    let run: IsolatedPluginRun;
    run = new IsolatedPluginRun({ start: start(), executeTool: vi.fn(), stream: fixture([done], requested),
      onEvent: event => { if (event.state === "paused") { expect(requested).not.toHaveBeenCalled(); run.resume(); } } });
    run.pause();
    expect((await run.run()).stopReason).toBe("completed");
    expect(requested).toHaveBeenCalledOnce();
  });

  it("pauses between tools; bounded send delivers ordered users at the next model boundary", async () => {
    const contexts: Context[] = [];
    const states: string[] = [];
    let calls = 0;
    let run: IsolatedPluginRun;
    run = new IsolatedPluginRun({ start: start({}, [read]), stream: fixture([answer([toolCall(), toolCall("Read", "call-2")]), done], c => contexts.push(c)),
      executeTool: async () => { if (++calls === 1) run.pause(); return { ok: true, content: "read" }; },
      onEvent: event => {
        if (event.state) states.push(event.state);
        if (event.state === "paused") {
          expect(calls).toBe(1);
          expect(run.send([{ id: "sent-1", role: "user", content: "Next instruction" }])).toEqual({ acceptedIds: ["sent-1"], rejectedIds: [] });
          run.resume();
        }
      },
    });
    const result = await run.run();
    expect(states).toContain("paused");
    expect(calls).toBe(2);
    expect(contexts[1].messages.at(-1)).toMatchObject({ role: "user", content: "Next instruction" });
    expect(result).toMatchObject({ stopReason: "completed", pendingMessageCount: 0, undeliveredMessageIds: [] });
  });

  it("continues after send during the final text event, without flattening it", async () => {
    let run: IsolatedPluginRun;
    const contexts: Context[] = [];
    run = new IsolatedPluginRun({ start: start(), stream: fixture([done, done], c => contexts.push(c)), executeTool: vi.fn(),
      onEvent: e => { if (e.type === "text" && e.turn === 1) run.send([{ id: "late", role: "user", content: "Follow up" }]); } });
    expect(await run.run()).toMatchObject({ stopReason: "completed", turns: 2, undeliveredMessageIds: [] });
    expect(contexts[1].messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
  });

  it.each(["stop", "abort"])("%s wakes pause and reports accepted undelivered IDs", async kind => {
    const controller = new AbortController();
    const events: RunEvent[] = [];
    const executeTool = vi.fn();
    let run: IsolatedPluginRun;
    run = new IsolatedPluginRun({ start: start(), signal: controller.signal, stream: fixture([done]), executeTool,
      onEvent: e => { events.push(e); if (e.state === "paused") { if (kind === "stop") run.stop(); else controller.abort(); } } });
    run.pause();
    run.send([{ id: "pending", role: "user", content: "Waiting" }]);
    expect(await run.run()).toMatchObject({ stopReason: "cancelled", turns: 0, pendingMessageCount: 1, undeliveredMessageIds: ["pending"] });
    expect(events.at(-1)).toMatchObject({ type: "state", state: "cancelled" });
    expect(executeTool).not.toHaveBeenCalled();
    expect(run.send([{ id: "too-late", role: "user", content: "No" }]).rejectedIds).toEqual(["too-late"]);
  });

  it("aborts a tool callback and suppresses all late non-state events", async () => {
    const events: RunEvent[] = [];
    let release!: (value: { ok: boolean; content: string }) => void;
    let run: IsolatedPluginRun;
    run = new IsolatedPluginRun({ start: start({}, [read]), stream: fixture([answer([toolCall()]), done]),
      onEvent: e => events.push(e), executeTool: () => new Promise(resolve => { release = resolve; queueMicrotask(() => run.stop()); }) });
    expect((await run.run()).stopReason).toBe("cancelled");
    const count = events.length;
    release({ ok: true, content: "late" });
    await Promise.resolve();
    expect(events).toHaveLength(count);
  });

  it("bounds model turns and cumulative tokens, preserving explicit zero counters", async () => {
    const executeTool = vi.fn(async () => ({ ok: true, content: "read" }));
    const maxTurns = new IsolatedPluginRun({ start: start({ maxTurns: 2 }, [read]), executeTool, stream: fixture([answer([toolCall()])]) });
    expect(await maxTurns.run()).toMatchObject({ stopReason: "max_turns", turns: 2, toolCalls: 2 });
    const maxTokens = new IsolatedPluginRun({ start: start({ maxTokens: 5 }, [read]), executeTool, stream: fixture([answer([toolCall()])]) });
    expect(await maxTokens.run()).toMatchObject({ stopReason: "max_tokens", turns: 2, toolCalls: 1, usage: { inputTokens: 4, outputTokens: 2, incomplete: false } });
    const zero = new IsolatedPluginRun({ start: start({ maxTokens: 1 }), executeTool, stream: fixture([answer([{ type: "text", text: "zero" }], usage(0, 0))]) });
    expect(await zero.run()).toMatchObject({ stopReason: "completed", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false } });
  });

  it("fails closed on missing usage and cannot dispatch its proposed tool", async () => {
    const missing = usage();
    Reflect.deleteProperty(missing, "input");
    const executeTool = vi.fn();
    const run = new IsolatedPluginRun({ start: start({ maxTokens: 100 }, [read]), executeTool, stream: fixture([answer([toolCall()], missing)]) });
    expect(await run.run()).toMatchObject({ stopReason: "max_tokens", toolCalls: 0, usage: { incomplete: true } });
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("times out while paused", async () => {
    vi.useFakeTimers();
    const run = new IsolatedPluginRun({ start: start({ timeoutMs: 50 }), executeTool: vi.fn(), stream: fixture([done]) });
    run.pause();
    const result = run.run();
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject({ stopReason: "timeout", turns: 0 });
  });

  it("aligns public numeric limit validation, including large safe token budgets", async () => {
    for (const maxTokens of [1, 10_000_001, Number.MAX_SAFE_INTEGER]) {
      expect(() => validateRunStart(start({ maxTokens }))).not.toThrow();
      const run = new IsolatedPluginRun({ start: start({ maxTokens }), executeTool: vi.fn(),
        stream: fixture([answer([{ type: "text", text: "Done" }], usage(0, 0))]) });
      expect(await run.run()).toMatchObject({ stopReason: "completed", turns: 1 });
    }
    for (const maxTokens of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
      expect(() => validateRunStart(start({ maxTokens }))).toThrow("INVALID_LIMIT");
    }
    for (const timeoutMs of [1, 300_000]) expect(() => validateRunStart(start({ timeoutMs }))).not.toThrow();
    for (const timeoutMs of [0, -1, 1.5, 300_001]) expect(() => validateRunStart(start({ timeoutMs }))).toThrow("INVALID_LIMIT");
    expect(() => validateRunStart(start({ maxTurns: 32 }))).not.toThrow();
    expect(() => validateRunStart(start({ maxTurns: 33 }))).toThrow("INVALID_LIMIT");
  });

  it.each([
    { timeoutMs: undefined, expected: 120_000 },
    { timeoutMs: 1, expected: 1 },
    { timeoutMs: 300_000, expected: 300_000 },
  ])("times out paused runs at $expected ms (configured $timeoutMs)", async ({ timeoutMs, expected }) => {
    vi.useFakeTimers();
    const stream = vi.fn<RunStream>();
    const run = new IsolatedPluginRun({ start: start({ timeoutMs }), executeTool: vi.fn(), stream });
    run.pause();
    let settled = false;
    const result = run.run().then(value => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ stopReason: "timeout", turns: 0 });
    expect(stream).not.toHaveBeenCalled();
  });

  it("defaults to eight model turns and accepts the public maximum of thirty-two", async () => {
    for (const [maxTurns, expected] of [[undefined, 8], [32, 32]] as const) {
      const run = new IsolatedPluginRun({ start: start({ maxTurns }, [read]),
        executeTool: async () => ({ ok: true, content: "read" }), stream: fixture([answer([toolCall()])]) });
      expect(await run.run()).toMatchObject({ stopReason: "max_turns", turns: expected, toolCalls: expected });
    }
  });

  it("bounds queue admission atomically and rejects duplicate message IDs", () => {
    const run = new IsolatedPluginRun({ start: start(), executeTool: vi.fn(), stream: fixture([done]) });
    const messages = Array.from({ length: RUN_LIMITS.queueMessages }, (_, i) => ({ id: `id-${i}`, role: "user" as const, content: "Queued" }));
    expect(run.send(messages).acceptedIds).toHaveLength(RUN_LIMITS.queueMessages);
    expect(run.send([messages[0]]).rejectedIds).toEqual(["id-0"]);
    expect(run.send([{ id: "overflow", role: "user", content: "No" }]).acceptedIds).toEqual([]);
  });

  it("denies undeclared model tools and sanitizes thrown tool faults", async () => {
    const denied = new IsolatedPluginRun({ start: start({}, [read]), executeTool: vi.fn(), stream: fixture([answer([toolCall("Bash")])]) });
    expect(await denied.run()).toMatchObject({ stopReason: "denied", error: { code: "TOOL_NOT_GRANTED", stage: "validation" } });
    const failed = new IsolatedPluginRun({ start: start({}, [read]), executeTool: async () => { throw new Error("secret-provider-key-private-path"); }, stream: fixture([answer([toolCall()])]) });
    const result = await failed.run();
    expect(result).toMatchObject({ stopReason: "failed", error: { code: "RUN_FAILED", stage: "tool", toolName: "Read" } });
    expect(JSON.stringify(result)).not.toContain("secret-provider-key-private-path");
  });

  it("returns native recoverable errors to the model, retaining tool error semantics", async () => {
    const contexts: Context[] = [];
    const run = new IsolatedPluginRun({ start: start({}, [read]), stream: fixture([answer([toolCall()]), done], c => contexts.push(c)),
      executeTool: async () => ({ ok: false, isError: true, content: "STALE_TAG: re-read before editing" }) });
    expect((await run.run()).stopReason).toBe("completed");
    expect(contexts[1].messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
  });

  it("admits sends at a pause after turn notification into the immediately upcoming model", async () => {
    const contexts: Context[] = [];
    let run: IsolatedPluginRun;
    run = new IsolatedPluginRun({ start: start({ maxTokens: 100 }), executeTool: vi.fn(),
      stream: (model, context, options) => {
        expect(model).toHaveProperty("webSearch", false);
        expect(options).toMatchObject({ maxTokens: 100, transport: "sse", maxRetries: 0 });
        return fixture([done], c => contexts.push(c))(model, context, options);
      },
      onEvent: event => {
        if (event.type === "turn") run.pause();
        if (event.state === "paused") { run.send([{ id: "boundary-send", role: "user", content: "Immediate instruction" }]); run.resume(); }
      },
    });
    expect(await run.run()).toMatchObject({ stopReason: "completed", turns: 1, undeliveredMessageIds: [] });
    expect(contexts[0].messages.at(-1)).toMatchObject({ role: "user", content: "Immediate instruction" });
  });

  it("bounds model text, native arguments/results and tool count before further dispatch", async () => {
    const executeTool = vi.fn(async () => ({ ok: true, content: "x".repeat(RUN_LIMITS.textBytes + 1) }));
    const oversizedText = new IsolatedPluginRun({ start: start(), executeTool,
      stream: fixture([answer([{ type: "text", text: "x".repeat(RUN_LIMITS.textBytes + 1) }])]) });
    expect(await oversizedText.run()).toMatchObject({ stopReason: "failed", error: { code: "OUTPUT_LIMIT" }, usage: { incomplete: true } });
    const argumentsLimit = new IsolatedPluginRun({ start: start({}, [read]), executeTool,
      stream: fixture([answer([toolCall("Read", "large", { path: "x".repeat(RUN_LIMITS.argumentBytes) })])]) });
    expect(await argumentsLimit.run()).toMatchObject({ stopReason: "failed", error: { code: "TOOL_ARGUMENT_LIMIT" } });
    const callsLimit = new IsolatedPluginRun({ start: start({}, [read]), executeTool,
      stream: fixture([answer(Array.from({ length: RUN_LIMITS.toolCalls + 1 }, (_, i) => toolCall("Read", `call-${i}`)))]) });
    expect(await callsLimit.run()).toMatchObject({ stopReason: "failed", error: { code: "TOOL_CALL_LIMIT" } });
    expect(executeTool).not.toHaveBeenCalled();
    const outputLimit = new IsolatedPluginRun({ start: start({}, [read]), executeTool, stream: fixture([answer([toolCall()])]) });
    expect(await outputLimit.run()).toMatchObject({ stopReason: "failed", error: { code: "TOOL_OUTPUT_LIMIT" }, toolCalls: 1 });
  });

  it("sanitizes event callback failures and honors native denied results", async () => {
    const callback = new IsolatedPluginRun({ start: start(), executeTool: vi.fn(), stream: fixture([done]),
      onEvent: () => { throw new Error("callback-secret"); } });
    const callbackResult = await callback.run();
    expect(callbackResult).toMatchObject({ stopReason: "failed", error: { code: "EVENT_CALLBACK_FAILED" } });
    expect(JSON.stringify(callbackResult)).not.toContain("callback-secret");
    const denied = new IsolatedPluginRun({ start: start({}, [read]), stream: fixture([answer([toolCall()])]),
      executeTool: async () => ({ ok: false, denied: true, content: "Denied" }) });
    expect(await denied.run()).toMatchObject({ stopReason: "denied", error: { code: "TOOL_DENIED", stage: "tool" } });
  });

  it("rejects forbidden tool grants and read-only edits before model dispatch", async () => {
    for (const request of [start({ permissionMode: "readOnly" }, [edit]), start({}, [{ ...read, name: "Bash" }]), start({ tools: undefined }, [read])]) {
      const stream = vi.fn<RunStream>();
      const run = new IsolatedPluginRun({ start: request, executeTool: vi.fn(), stream });
      expect(await run.run()).toMatchObject({ stopReason: "failed", error: { code: "INVALID_SETUP", stage: "setup" } });
      expect(stream).not.toHaveBeenCalled();
    }
  });
});
