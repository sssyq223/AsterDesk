import { getCurrentTools, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Context, type Model, type Models } from "@earendil-works/pi-ai";
import type { UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import { usageToPi } from "./agent-messages.js";

type RequestOptions = Parameters<Models["stream"]>[2] | Parameters<Models["streamSimple"]>[2];
const cleanups = new Set<DesktopAgentRuntime>();
afterEach(async () => {
  vi.useRealTimers();
  for (const runtime of cleanups) await runtime.dispose();
  cleanups.clear();
  vi.restoreAllMocks();
});

const call = { type: "toolCall" as const, id: "list", name: "TaskList", arguments: {}, thoughtSignature: "tool-signature" };
const answer: AssistantMessage["content"] = [
  { type: "thinking", thinking: "working", thinkingSignature: "signed" },
  { type: "text", text: "The list is empty.", textSignature: "final-id" },
];
function reply(model: Model<Api>, content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return { role: "assistant", model: model.id, api: model.api, provider: model.provider, timestamp: 42,
    content, stopReason: "stop", usage: usageToPi(undefined), ...overrides };
}

function scoredReply(suggestion: string, confidence = 0.92): string {
  return JSON.stringify({ suggestion, confidence });
}

function fixture(opts: { history?: UiMessage[]; extension?: string; tool?: boolean; omit?: boolean; final?: Partial<AssistantMessage> } = {}) {
  const events = vi.fn();
  const hostCalls: string[] = [];
  const runtime = new DesktopAgentRuntime({
    history: opts.history,
    trustedExtensions: opts.extension ? [{ id: opts.extension, entry: join(opts.extension, "hook.cjs"),
      label: "Fixture", root: opts.extension, source: "plugin" }] : [],
    sessionId: "session", mode: "agent", thinkingLevel: opts.omit ? "omit" : "high", fastMode: true,
    provider: { id: "test", name: "Test", modelId: "model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture",
      apiStyle: "responses", supportsReasoning: true, supportedThinkingLevels: ["off", "high"], headers: { "X-Team": "test" } },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string) => { hostCalls.push(method); return undefined as T; }, onNotification: () => () => {} },
    onEvent: events, compactionSettings: { enabled: false, reserveTokens: 4096, keepRecentTokens: 2048 },
  });
  cleanups.add(runtime);
  // Only replace the provider boundary. Keep Agent, retries, tool execution, conversion and capture real.
  const { models } = runtime as unknown as { models: Models };
  const stream = vi.fn((model: Model<Api>, context: Context, options?: RequestOptions) => {
    const output = createAssistantMessageEventStream();
    const tool = opts.tool && !context.messages.some(m => m.role === "toolResult");
    const message = tool ? reply(model, [call], { stopReason: "toolUse" }) : reply(model, answer, opts.final);
    queueMicrotask(async () => {
      if (opts.extension) {
        const payload = { input: [{ role: "user", content: "original" }] };
        await options?.onPayload?.(payload, model);
      }
      output.push({ type: "done", reason: tool ? "toolUse" : message.stopReason === "length" ? "length" : "stop", message });
      output.end();
    });
    return output;
  });
  const complete = vi.fn(async (model: Model<Api>, _context: Context, _options?: RequestOptions) =>
    reply(model, [{ type: "thinking", thinking: "not a suggestion" }, { type: "text", text: scoredReply("  What should I check next?  ") }]));
  vi.spyOn(models, "streamSimple").mockImplementation(stream);
  vi.spyOn(models, "stream").mockImplementation(stream);
  vi.spyOn(models, "completeSimple").mockImplementation(complete);
  vi.spyOn(models, "complete").mockImplementation(complete);
  return { runtime, events, hostCalls, models, stream, complete };
}

describe("live next-message prediction", () => {
  it.each([false, true])("checks restored signed history when resending a turn (changed: %s)", async (changed) => {
    const createdAt = new Date(42).toISOString();
    const { runtime, stream, complete } = fixture({ history: [
      { id: "u1", role: "user", content: "Plan the migration", status: "complete", createdAt },
      { id: "a1", role: "assistant", content: "First step", status: "complete", createdAt,
        providerReplay: { version: 1, api: "openai-responses", providerId: "test", model: "model",
          content: [{ type: "text", text: "First step", textSignature: "original-id" }] } },
    ] });
    await runtime.prompt("What comes next?", undefined, "resend");
    const prefix = stream.mock.calls[0][1].messages;
    const restored = prefix.find(m => m.role === "assistant");
    if (restored?.role !== "assistant" || restored.content[0].type !== "text") throw new Error("Missing replay");
    expect(restored.content[0].textSignature).toBe("original-id");
    if (changed) restored.content[0].textSignature = "edited-id";
    const result = await runtime.predictNextMessage("resend");
    if (changed) {
      expect(complete).not.toHaveBeenCalled();
      expect(result.text).toBe("");
    } else {
      expect(result.text).toBe("What should I check next?");
      expect(complete.mock.calls[0][1].messages.slice(0, -2)).toStrictEqual(prefix);
    }
  });

  it("asks for the strongest grounded next step after a milestone", async () => {
    const { runtime, complete } = fixture();
    await runtime.prompt("Plan the migration first. No changes yet.", undefined, "plan");
    const draft = "按这个方案进入 P0，先分析项目结构和技术栈。";
    complete.mockImplementationOnce(async model => reply(model, [{ type: "text", text: scoredReply(draft, 0.52) }]));
    expect(await runtime.predictNextMessage("plan")).toEqual({ text: draft });
    const instructions = JSON.stringify(complete.mock.calls[0][1].messages.at(-1));
    expect(instructions).toMatch(/app-generated request for a suggested next user message/i);
    expect(instructions).toMatch(/rather than a generally useful follow-up/i);
    expect(instructions).toMatch(/choose the strongest grounded move/i);
    expect(instructions).toMatch(/personal, emotional, or interpersonal/i);
    expect(instructions).toMatch(/never invent.*approvals/i);
    expect(instructions).toMatch(/do not predict consent or continue after an explicit stop/i);
    expect(instructions).not.toMatch(/read-only question|grounded clarification/i);
  });

  it("forks the last effective request after a real tool result and appends only the native final reply and prediction tail", async () => {
    const { runtime, stream, complete, events, hostCalls } = fixture({ tool: true });
    await runtime.prompt("List the tasks", undefined, "turn");
    expect(stream).toHaveBeenCalledTimes(2);
    const [model, prefix, request] = stream.mock.calls[1];
    expect(prefix.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "TaskList", toolCallId: "list" });
    const status = runtime.getStatus();
    const before = [events.mock.calls.length, hostCalls.length];
    expect(await runtime.predictNextMessage("other")).toEqual({ text: "" });
    expect(await runtime.predictNextMessage("turn", "a".repeat(8001))).toEqual({ text: "" });
    expect(complete).not.toHaveBeenCalled();
    expect(await runtime.predictNextMessage("turn", "Prefer a question.")).toEqual({ text: "What should I check next?" });
    const [branchModel, branch, options] = complete.mock.calls[0];
    expect(branchModel).toEqual(model);
    expect(getCurrentSystemPrompt(branch.messages)).toBe(getCurrentSystemPrompt(prefix.messages));
    expect(getCurrentTools(branch.messages)).toEqual(getCurrentTools(prefix.messages));
    expect(getCurrentTools(branch.messages).length).toBeGreaterThan(0);
    expect(branch.messages.slice(0, -2)).toEqual(prefix.messages);
    expect(branch.messages.at(-2)).toEqual({ ...reply(model, answer), thinkingLevel: "high" });
    expect(branch.messages.at(-1)).toMatchObject({ role: "user", content: [
      { type: "text", text: expect.stringMatching(/app-generated request[\s\S]*"suggestion"[\s\S]*"confidence"[\s\S]*Prefer a question\.$/) },
    ] });
    expect(JSON.stringify(branch.messages.at(-1))).not.toContain("Summarize");
    expect(request?.disableContinuation).not.toBe(true);
    expect(options).toMatchObject({ sessionId: "session", disableContinuation: true, reasoning: "high", headers: { "X-Team": "test" },
      serviceTier: "priority", maxRetries: 0, toolChoice: "none" });
    expect(options?.signal).not.toBe(request?.signal);
    expect(options?.headers).toEqual(request?.headers);
    expect(options?.cacheRetention).toBe(request?.cacheRetention);
    expect(options?.transport).toBe(request?.transport);
    expect(options?.maxTokens).toBeLessThanOrEqual(512);
    expect(options?.timeoutMs).toBe(30_000);
    expect(runtime.getStatus()).toEqual(status);
    expect([events.mock.calls.length, hostCalls.length]).toEqual(before);
    expect(await runtime.predictNextMessage("turn")).toEqual({ text: "" });
    expect(complete).toHaveBeenCalledOnce();
    await runtime.prompt("Real next turn", undefined, "turn-2");
    expect(JSON.stringify(stream.mock.calls.at(-1)?.[1].messages)).not.toMatch(/Prefer a question|What should I check next|ABSTAIN/);
  });

  it.each([
    ["no-op", "return undefined;", true],
    ["replacement", "return { ...payload, input: [] };", false],
    ["in-place edit", "payload.input[0].content = 'edited';", false],
    ["handler failure", "throw Error('fixture');", false],
  ] as const)("checks the actual provider hook result: %s", async (_, body, eligible) => {
    const extension = mkdtempSync(join(tmpdir(), "prediction-hook-"));
    try {
      writeFileSync(join(extension, "hook.cjs"),
        'module.exports = pi => { pi.on("before_provider_request", ({ payload }) => { ' + body + ' }); };');
      const { runtime, complete } = fixture({ extension });
      await runtime.loadTrustedExtensions();
      expect(runtime.getTrustedExtensionReports()).toMatchObject([{ state: "loaded", eventNames: ["before_provider_request"] }]);
      await runtime.prompt("Hello", undefined, "turn");
      expect(await runtime.predictNextMessage("turn")).toEqual({ text: eligible ? "What should I check next?" : "" });
      expect(complete).toHaveBeenCalledTimes(eligible ? 1 : 0);
    } finally {
      rmSync(extension, { recursive: true, force: true });
    }
  });

  it("retains the raw adapter path for omitted thinking", async () => {
    const { runtime, models, stream, complete } = fixture({ omit: true });
    await runtime.prompt("Hello", undefined, "turn");
    expect(await runtime.predictNextMessage("turn")).toEqual({ text: "What should I check next?" });
    expect(models.completeSimple).not.toHaveBeenCalled();
    expect(complete.mock.calls[0][0]).toEqual(stream.mock.calls[0][0]);
    expect(complete.mock.calls[0][0].thinkingLevelMap?.off).toBeNull();
  });

  it.each([
    [scoredReply("Private draft", 0.81), "accepted", 0.81],
    [scoredReply("Private draft", 0.24), "accepted", 0.24],
    [scoredReply("", 0), "abstained", 0],
    ['{"suggestion":null}', "abstained", null],
    ['{"suggestion":null,"confidence":0.95}', "abstained", 0.95],
    ['{"suggestion":"Private draft"}', "accepted", null],
    ['{"suggestion":"Private draft","confidence":"Private score"}', "accepted", null],
    ['{"confidence":0.99}', "invalid_schema", null],
    ["Private draft", "invalid_json", null],
  ] as const)("records a content-free prediction decision: %s", async (raw, reason, confidence) => {
    const { runtime, complete } = fixture();
    await runtime.prompt("Private question", undefined, "turn");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    complete.mockImplementationOnce(async model => reply(model, [{ type: "text", text: raw }]));
    const result = await runtime.predictNextMessage("turn", "Private instructions");
    expect(result).toEqual({ text: reason === "accepted" ? "Private draft" : "" });
    const lines = stderr.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[agent-runtime] tab-prediction "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/Private|threshold/);
    expect(JSON.parse(lines[0].slice("[agent-runtime] tab-prediction ".length))).toMatchObject({
      reason, confidence, stopReason: "stop", elapsedMs: expect.any(Number),
    });
  });

  it("accepts a late suggestion before the 30-second deadline", async () => {
    const { runtime, complete } = fixture();
    await runtime.prompt("One", undefined, "first");
    vi.useFakeTimers();
    complete.mockImplementationOnce(model => new Promise(resolve => {
      setTimeout(() => resolve(reply(model, [{ type: "text", text: scoredReply("What next?") }])), 29_999);
    }));
    const prediction = runtime.predictNextMessage("first");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(await prediction).toEqual({ text: "What next?" });
    expect(complete).toHaveBeenCalledOnce();
  });

  it.each(["new turn", "dispose", "timeout"])("aborts on %s even if the provider ignores the signal", async reason => {
    const { runtime, complete } = fixture();
    await runtime.prompt("One", undefined, "first");
    if (reason === "timeout") vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    let finish!: () => void;
    complete.mockImplementationOnce(model => new Promise(resolve => {
      finish = () => resolve(reply(model, [{ type: "text", text: scoredReply("Stale") }]));
    }));
    const prediction = runtime.predictNextMessage("first");
    expect(runtime.getStatus().isRunning).toBe(false);
    const signal = complete.mock.calls[0][2]?.signal;
    expect(signal?.aborted).toBe(false);
    if (reason === "new turn") {
      const next = runtime.prompt("Two", undefined, "second");
      expect(await runtime.predictNextMessage("second")).toEqual({ text: "" });
      await next;
    } else if (reason === "dispose") {
      await runtime.dispose();
      cleanups.delete(runtime);
    } else {
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(signal?.aborted).toBe(true);
    expect(await prediction).toEqual({ text: "" });
    const decision = stderr.mock.calls.map(([line]) => String(line)).find(line =>
      line.startsWith("[agent-runtime] tab-prediction ") && /"reason":"(timeout|cancelled)"/.test(line));
    expect(decision).toContain(reason === "timeout" ? '"reason":"timeout"' : '"reason":"cancelled"');
    if (reason === "timeout") expect(decision).toContain('"elapsedMs":30000');
    finish();
    expect(await runtime.predictNextMessage("first")).toEqual({ text: "" });
    expect(complete).toHaveBeenCalledOnce();
  });

  it.each(["length", "aborted", "error", "toolUse", "tool", "empty", "multiline", "long", "uncertain", "approval", "mismatch", "rejection"])(
    "abstains without emitting events or running a tool: %s", async scenario => {
      const { runtime, complete, events, hostCalls } = fixture();
      await runtime.prompt("Hello", undefined, "turn");
      const before = [events.mock.calls.length, hostCalls.length];
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      complete.mockImplementationOnce(async model => {
        if (scenario === "rejection") throw new Error("fixture failure");
        const text = ({ empty: "  ", multiline: "A\nB", long: "x".repeat(121), uncertain: "<ABSTAIN>", approval: "I approve this" } as Record<string, string>)[scenario] ?? "Draft";
        const result = reply(model, [{ type: "text", text: scoredReply(text) }]);
        if (scenario === "tool") result.content.push(call);
        if (scenario === "mismatch") result.model = "different";
        if (scenario === "length" || scenario === "aborted" || scenario === "error" || scenario === "toolUse") result.stopReason = scenario;
        return result;
      });
      expect(await runtime.predictNextMessage("turn")).toEqual({ text: "" });
      const log = stderr.mock.calls.map(([line]) => String(line)).join("");
      expect(log).not.toMatch(/fixture failure|I approve this|Draft/);
      if (scenario === "length") expect(log).toContain('"stopReason":"length"');
      if (scenario === "rejection") expect(log).toContain('"reason":"provider_error"');
      expect(complete).toHaveBeenCalledOnce();
      expect([events.mock.calls.length, hostCalls.length]).toEqual(before);
    });

  it.each([
    [scoredReply("下一步呢？", 0.8), "下一步呢？"],
    [scoredReply("Next?", 1), "Next?"],
    [scoredReply("Next?", 0), "Next?"],
    [scoredReply("Next?", -1), "Next?"],
    [scoredReply("Next?", 1.01), "Next?"],
    [scoredReply("", 0), ""],
    ['{"suggestion":"Next?"}', "Next?"],
    ['{"suggestion":"Next?","confidence":"0.95"}', "Next?"],
    ['{"suggestion":"Next?","confidence":null}', "Next?"],
    ['{"suggestion":"Next?","confidence":1e400}', "Next?"],
    ['{"suggestion":null}', ""],
    ['{"suggestion":"I approve this"}', ""],
    [scoredReply("同意执行", 0.24), ""],
    ['{"suggestion":"Next?","why":"extra"}', ""],
    ['{"suggestion":123,"confidence":1}', ""],
    ['{"suggestion":"Next?","confidence":1,"why":"extra"}', ""],
    ['{"suggestion":"Next?","confidence":1', ""],
    ["Next?", ""],
    ["null", ""],
  ])("validates the draft independently of confidence, without resampling: %s", async (raw, expected) => {
    const { runtime, complete } = fixture();
    await runtime.prompt("Hello", undefined, "turn");
    complete.mockImplementationOnce(async model => reply(model, [{ type: "text", text: raw }]));
    expect(await runtime.predictNextMessage("turn")).toEqual({ text: expected });
    expect(await runtime.predictNextMessage("turn")).toEqual({ text: "" });
    expect(complete).toHaveBeenCalledOnce();
  });

  it.each(["overflow", "partial", "mismatch"])("skips sampling an ineligible main response: %s", async reason => {
    const { runtime, complete } = fixture({ final: reason === "overflow"
      ? { usage: { ...usageToPi(undefined), input: 1_000_000_000 } }
      : reason === "partial" ? { stopReason: "length" } : { provider: "different" } });
    await runtime.prompt("Hello", undefined, "turn");
    expect(await runtime.predictNextMessage("turn")).toEqual({ text: "" });
    expect(complete).not.toHaveBeenCalled();
  });
});
