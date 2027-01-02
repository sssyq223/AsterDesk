import { describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { generateAssistantWake, type AssistantWakeInput } from "./assistant-wake.js";
import { estimatePromptTextTokens } from "./compaction-summary-input.js";

const model = { id: "selected-current", provider: "fixture", api: "openai-completions", baseUrl: "https://invalid.test",
  contextWindow: 32_000, maxTokens: 4_000, reasoning: false } as Model<Api>;
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const input = (): AssistantWakeInput => ({ sessionId: "assistant", now: "2027-01-01T12:00:00Z",
  wakePrompt: "Check whether the launch needs attention.", instructions: "Persona: concise English.",
  messages: [{ role: "user", content: "Launch is tomorrow." }, { role: "assistant", content: "I will check later." }],
  readData: { tasks: [{ id: "launch", status: "completed" }], reminders: [] } });
function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return { role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "text", text }], stopReason, timestamp: 1, usage };
}
function fixture(...replies: AssistantMessage[]) {
  const complete = vi.fn<Models["completeSimple"]>();
  for (const response of replies) complete.mockResolvedValueOnce(response);
  return { complete, binding: { model, models: { completeSimple: complete }, sessionId: "assistant",
    provider: { id: "fixture", name: "Fixture", modelId: model.id, apiKey: "fixture-only", supportsReasoning: false,
      supportedThinkingLevels: ["off" as const] } } };
}
const finish = (text: string | null = null) => reply(JSON.stringify({ text }));
const read = (name: string, id = "read-1", args: { action?: string } = {}): AssistantMessage => ({ ...reply("", "toolUse"),
  content: [{ type: "toolCall", name, id, arguments: args }] });
const run = (f: ReturnType<typeof fixture>, data = input(), signal = new AbortController().signal) =>
  generateAssistantWake(f.binding, data, signal);

describe("bounded assistant wake", () => {
  it("uses the latest supplied context and persona in a transient non-user request", async () => {
    const f = fixture(finish("The launch is complete."));
    const data = input();
    data.messages = [...data.messages, { role: "user", content: "Actually, the launch finished just now." }];
    const before = structuredClone(data);
    const result = await run(f, data);
    expect(result).toMatchObject({ text: "The launch is complete.", usage,
      accounting: { modelRequests: 1, responses: 1, readToolCalls: 0, unreportedRequests: 0 } });
    expect(data).toEqual(before);
    const [selected, context, options] = f.complete.mock.calls[0]!;
    expect(selected.id).toBe("selected-current");
    expect(context.systemPrompt).toContain("Persona: concise English.");
    expect(context.messages.filter(message => message.role === "user")).toHaveLength(1);
    expect(context.messages.at(-1)).toMatchObject({ role: "system", content: expect.stringContaining("Read calls remaining: 2.") });
    expect(JSON.stringify(context)).toContain("Actually, the launch finished just now.");
    expect(JSON.stringify(context)).toContain("not a user message");
    expect(options).toMatchObject({ maxTokens: 1000, maxRetries: 0, disableContinuation: true });
    expect(selected).toMatchObject({ webSearch: false });
    expect(context.tools?.map(tool => tool.name)).toEqual(["read_tasks", "read_reminders"]);
  });

  it.each([null, "  "])("accounts for intentional silence (%s) without a scheduling result", async text => {
    const f = fixture(finish(text));
    const result = await run(f);
    expect(result).toMatchObject({ text: null, usage, accounting: { modelRequests: 1, responses: 1 } });
    expect(result).not.toHaveProperty("nextWake");
    const context = f.complete.mock.calls[0]![1];
    for (const rule of ["idle contact opportunity", "not a user message", "Do not manufacture user activity",
      "repeat follow-up after completion", "Silence is allowed", "No memory, reminder or task writes", "program schedules idle checks"])
      expect(context.systemPrompt).toContain(rule);
    expect(context.systemPrompt).toContain('Return ONLY a JSON object {"text":string|null}');
    expect(context.systemPrompt).not.toContain("nextWake");
  });

  it("reads only supplied task/reminder snapshots, then completes within three requests", async () => {
    const f = fixture(read("read_tasks"), read("read_reminders", "read-2"), finish("Everything is done."));
    const result = await run(f);
    expect(result).toMatchObject({ text: "Everything is done.", accounting: { modelRequests: 3, readToolCalls: 2, responses: 3 },
      usage: { input: 30, output: 15, totalTokens: 45 } });
    const context: Context = f.complete.mock.calls[2]![1];
    expect(context.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
    expect(JSON.stringify(context)).toContain('completed');
  });

  it("keeps each phase reminder transient, after paired reads, and leaves replay unchanged", async () => {
    const first = { ...read("read_tasks"), content: [
      { type: "text" as const, text: "I will inspect the tasks." }, ...read("read_tasks").content,
    ] };
    const second = read("read_reminders", "read-2");
    const before = structuredClone([first, second]);
    const f = fixture(first, second, finish("Checked."));
    expect(await run(f)).toMatchObject({ text: "Checked." });
    for (const [index, [, context, options]] of f.complete.mock.calls.entries()) {
      const updates = context.messages.filter(message => message.role === "system");
      expect(updates).toHaveLength(1);
      expect(context.messages.at(-1)).toMatchObject({ role: "system", content: expect.stringContaining(`Read calls remaining: ${2 - index}.`) });
      expect(options?.toolChoice).toBe(index === 2 ? "none" : undefined);
      expect(context.messages.filter(message => message.role === "assistant")).toEqual(before.slice(0, index));
      expect(context.messages.filter(message => message.role === "toolResult")).toHaveLength(index);
    }
    expect([first, second]).toEqual(before);
  });

  it("can finalize after one read without spending the remaining read or adding a request", async () => {
    const f = fixture(read("read_tasks"), finish("Checked."));
    expect(await run(f)).toMatchObject({ text: "Checked.", accounting: { modelRequests: 2, readToolCalls: 1 } });
    expect(f.complete.mock.calls[1]![1].messages.at(-1)).toMatchObject({ role: "system",
      content: expect.stringContaining("Read calls remaining: 1.") });
    expect(f.complete).toHaveBeenCalledTimes(2);
  });

  it.each(["那两笔报销金额核对出来了吗？", '```json\n{"text":null}\n```', "null"])("still rejects noncontract follow-up text without repair or retry: %s", async raw => {
    const first = read("read_tasks");
    first.content.push({ type: "toolCall", name: "read_reminders", id: "read-2", arguments: {} });
    const f = fixture(first, reply(raw));
    const result = await run(f);
    expect(result).toMatchObject({ text: null, error: "invalid_response", failure: { phase: "tool_followup", request: 2,
      reason: raw === "null" ? "decision_root_invalid" : "decision_json_syntax", stopReason: "stop", textChars: raw.length },
      accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 } });
    if (raw !== "null") expect(JSON.stringify(result)).not.toContain(raw);
    expect(f.complete.mock.calls[1]![2]?.toolChoice).toBe("none");
    expect(f.complete).toHaveBeenCalledTimes(2);
  });

  it("accepts non-final provider turns for reads but never publishes a non-final decision", async () => {
    const f = fixture({ ...read("read_tasks"), endTurn: false }, finish("Checked."));
    expect(await run(f)).toMatchObject({ text: "Checked.", accounting: { modelRequests: 2, readToolCalls: 1 } });
    expect(await run(fixture({ ...finish("Not final."), endTurn: false }))).toMatchObject({ error: "invalid_response", text: null });
  });

  it("rejects oversized context before dispatching any model request", async () => {
    const f = fixture();
    expect(await run(f, { ...input(), messages: [{ role: "user", content: "x".repeat(65_000) }] }))
      .toMatchObject({ error: "input_budget", accounting: { modelRequests: 0 } });
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("admits the entire trusted phase tail within the input budget before dispatch", async () => {
    const baseline = fixture(finish());
    await run(baseline);
    const context = baseline.complete.mock.calls[0]![1];
    const completeCost = estimatePromptTextTokens(JSON.stringify(context)) + 1000 + 512;
    const withoutTailCost = estimatePromptTextTokens(JSON.stringify({ ...context,
      messages: context.messages.slice(0, -1) })) + 1000 + 512;
    expect(completeCost).toBeGreaterThan(withoutTailCost);
    const bounded = fixture(finish());
    bounded.binding.model = { ...model, contextWindow: Math.floor((completeCost + withoutTailCost) / 2 / 0.8) };
    expect(await run(bounded)).toMatchObject({ text: null, error: "input_budget", accounting: { modelRequests: 0 } });
    expect(bounded.complete).not.toHaveBeenCalled();
  });

  it("stops at the read budget without an extra billable request", async () => {
    const f = fixture(read("read_tasks"), read("read_tasks", "r2"), read("read_reminders", "r3"));
    expect(await run(f)).toMatchObject({ text: null, error: "budget_exhausted",
      accounting: { modelRequests: 3, readToolCalls: 2, responses: 3 } });
    expect(f.complete.mock.calls[2]![2]?.toolChoice).toBe("none");
    expect(f.complete).toHaveBeenCalledTimes(3);
  });

  it.each(["Write", "memory_save", "AssistantReminder", "AssistantProposeTask", "read_tasks"].map(name =>
    read(name, "r", name === "read_tasks" ? { action: "delete" } : {})))("rejects unauthorized tools or arguments without execution/retry", async response => {
    const f = fixture(response);
    expect(await run(f)).toMatchObject({ text: null, error: "unauthorized_tool",
      accounting: { modelRequests: 1, readToolCalls: 0 } });
    expect(f.complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    reply("not JSON"), reply('{"text":42}'), reply('{}'), reply('{"text":"partial"}', "length"),
    reply('{"text":null,"nextWake":null}'),
    reply('{"text":"Do not publish","nextWake":{"startAt":"2027-01-02T12:00:00Z","prompt":"Check later"}}'),
    reply('{"text":null,"schedule":true}'), reply(JSON.stringify({ text: "x".repeat(4001) })),
  ])("fails malformed, extra-field or incomplete responses without retry", async response => {
    const f = fixture(response);
    const result = await run(f);
    expect(result).toMatchObject({ error: "invalid_response", text: null, usage,
      accounting: { modelRequests: 1, responses: 1, readToolCalls: 0, unreportedRequests: 0 } });
    expect(result).not.toHaveProperty("nextWake");
    expect(f.complete).toHaveBeenCalledTimes(1);
  });

  it("records provider errors and thrown failures without blind retries", async () => {
    const f = fixture(reply("", "error"));
    expect(await run(f)).toMatchObject({ error: "provider_failed", usage, accounting: { modelRequests: 1, responses: 1, unreportedRequests: 0 } });
    const failed = fixture();
    failed.complete.mockRejectedValueOnce(Error("sensitive provider detail"));
    const result = await run(failed);
    expect(result).toMatchObject({ error: "provider_failed", accounting: { modelRequests: 1, responses: 0, unreportedRequests: 1 } });
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(failed.complete).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("retains safe follow-up diagnostics for a returned/thrown error (%s)", async thrown => {
    const f = fixture(read("read_tasks"));
    const message = "400 invalid request Authorization: Bearer fixture-secret; user-body-private";
    if (thrown) f.complete.mockRejectedValueOnce(Object.assign(Error(message), { status: 400 }));
    else f.complete.mockResolvedValueOnce({ ...reply("", "error"), errorMessage: message });
    const result = await run(f);
    expect(result).toMatchObject({ text: null, error: "provider_failed", failure: {
      phase: "tool_followup", request: 2, status: 400, code: "PROVIDER_REQUEST_INVALID",
      message: "The provider rejected the request format or parameters.",
    } });
    expect(JSON.stringify(result)).not.toMatch(/fixture-secret|user-body-private|Authorization/);
    expect(f.complete).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch an already cancelled wake", async () => {
    const f = fixture();
    const abort = new AbortController(); abort.abort();
    expect(await run(f, input(), abort.signal)).toMatchObject({ error: "aborted", accounting: { modelRequests: 0 } });
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("cancels a pending request promptly and discards a late completion", async () => {
    const f = fixture();
    const abort = new AbortController();
    let resolve!: (value: AssistantMessage) => void;
    f.complete.mockImplementationOnce(async () => {
      queueMicrotask(() => abort.abort());
      return new Promise<AssistantMessage>(done => { resolve = done; });
    });
    const result = await run(f, input(), abort.signal);
    expect(result).toMatchObject({ error: "aborted", text: null,
      accounting: { modelRequests: 1, responses: 0, unreportedRequests: 1 } });
    expect(result.failure).toMatchObject({ phase: "initial_request", request: 1, code: "TURN_ABORTED" });
    resolve(finish("Do not publish this."));
    await Promise.resolve();
    expect(result.text).toBeNull();
    expect(f.complete).toHaveBeenCalledTimes(1);
  });

  it("handles a provider that aborts synchronously and rejects without an unhandled promise", async () => {
    const f = fixture();
    const abort = new AbortController();
    f.complete.mockImplementationOnce(() => { abort.abort(); return Promise.reject(Error("cancelled")); });
    expect(await run(f, input(), abort.signal)).toMatchObject({ error: "aborted", accounting: { modelRequests: 1 } });
  });

  it("enforces a total timeout even when the provider ignores cancellation", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.complete.mockImplementationOnce(() => new Promise(() => undefined));
      const running = run(f);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await running).toMatchObject({ error: "timeout", text: null, accounting: { modelRequests: 1 },
        failure: { phase: "initial_request", request: 1, code: "TIMEOUT" } });
    } finally { vi.useRealTimers(); }
  });
});

it.each(["cancel", "timeout"])("preserves tool-followup accounting when interrupted by %s", async kind => {
  vi.useFakeTimers();
  const f = fixture(read("read_tasks"));
  const abort = new AbortController();
  let started!: () => void;
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  f.complete.mockImplementationOnce(() => { started(); return new Promise(() => undefined); });
  try {
    const running = run(f, input(), abort.signal);
    await dispatched;
    if (kind === "cancel") abort.abort();
    else await vi.advanceTimersByTimeAsync(60_000);
    expect(await running).toMatchObject({ text: null, error: kind === "cancel" ? "aborted" : "timeout",
      failure: { phase: "tool_followup", request: 2, code: kind === "cancel" ? "TURN_ABORTED" : "TIMEOUT" },
      accounting: { modelRequests: 2, responses: 1, readToolCalls: 1, unreportedRequests: 1 },
      usage });
    expect(f.complete).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

const validationCases: [AssistantMessage, string][] = [
  [reply('{"text":"complete JSON"}', "length"), "response_truncated"],
  [reply('{"text":', "length"), "response_truncated"],
  [{ ...finish("Not final"), endTurn: false }, "response_not_final"],
  [reply(""), "decision_text_missing"],
  [{ ...reply(""), content: [{ type: "thinking", thinking: "PRIVATE_REASONING_SENTINEL" }] }, "decision_text_missing"],
  [reply('{"text":'), "decision_json_syntax"],
  [reply('```json\n{"text":null}\n```'), "decision_json_syntax"],
  [reply('[]'), "decision_root_invalid"],
  [reply('null'), "decision_root_invalid"],
  [reply('{}'), "decision_field_missing"],
  [reply('{"text":null,"nextWake":null}'), "decision_extra_fields"],
  [reply('{"text":7}'), "decision_text_type"],
  [reply(JSON.stringify({ text: "x".repeat(4001) })), "decision_text_too_long"],
  [{ ...finish(), model: "PRIVATE_MODEL_SENTINEL" }, "response_identity_mismatch"],
  [{ ...finish(), provider: "PRIVATE_PROVIDER_SENTINEL" }, "response_identity_mismatch"],
  [{ ...finish(), api: "openai-responses" }, "response_identity_mismatch"],
  [{ ...finish(), deferred: { provider: model.provider, modelId: model.id, api: model.api, id: "PRIVATE_DEFERRED_SENTINEL" } }, "response_deferred"],
  [reply('{"text":null}', "deferred"), "response_deferred"],
  [reply('{"text":null}', "pending"), "response_not_final"],
  [{ ...finish(), errorMessage: "PRIVATE_ERROR_SENTINEL" }, "response_error_flag"],
  [Object.assign(finish(), { content: [{ type: "image", data: "PRIVATE_IMAGE_SENTINEL", mimeType: "image/png" }] }), "response_content_unsupported"],
  [{ ...read("read_tasks", "read-3"), stopReason: "stop" }, "response_tool_stop_mismatch"],
];
it.each(validationCases)("distinguishes invalid tool follow-up metadata without retries: %s -> %s", async (response, reason) => {
  const first = read("read_tasks");
  first.content.push({ type: "toolCall", name: "read_reminders", id: "read-2", arguments: {} });
  const f = fixture(first, response);
  const result = await run(f);
  expect(result).toMatchObject({ text: null, error: "invalid_response", failure: {
    phase: "tool_followup", request: 2, code: "INVALID_RESPONSE", reason, stopReason: response.stopReason,
  }, accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 } });
  if (response.endTurn !== undefined) expect(result.failure).toHaveProperty("endTurn", response.endTurn);
  expect(result.failure?.textChars).toBe(response.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").length);
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|nextWake/);
  expect(f.complete).toHaveBeenCalledTimes(2);
});

it("filters unknown stop metadata before returning across the sidecar boundary", async () => {
  const f = fixture(Object.assign(finish(), { stopReason: "PRIVATE_STOP_SENTINEL", endTurn: "PRIVATE_END_SENTINEL" }));
  const result = await run(f);
  expect(result.failure).toMatchObject({ reason: "response_not_final", textChars: 13 });
  expect(result.failure).not.toHaveProperty("stopReason");
  expect(result.failure).not.toHaveProperty("endTurn");
  expect(JSON.stringify(result)).not.toContain("PRIVATE_");
});

describe("idle check dispatch state and instruction scope", () => {
  const dispatch = () => ({ trigger: "manual" as const, state: {
    sessionId: "assistant", observedAt: "2027-01-01T12:00:00Z", enabled: true, paused: false,
    waiting: false, silentCount: 0, remainingAutomaticRuns: 4, timeZone: "UTC", pending: null,
  } });
  it("carries contextual initiative without an explicit follow-up request through every read phase", async () => {
    const history = [{ role: "user" as const, content: "A debit is unresolved. Stay paused if paused. Only reply received to this message." },
      { role: "assistant" as const, content: "Received." }];
    const state = dispatch();
    const f = fixture(read("read_tasks"), read("read_reminders", "read-2"), finish("Has the debit been identified?"));
    const data = { ...input(), messages: history, readData: { tasks: [], reminders: [] }, dispatchContext: state };
    const before = structuredClone(data);
    expect(await run(f, data)).toMatchObject({ text: "Has the debit been identified?", accounting: { modelRequests: 3, readToolCalls: 2 } });
    for (const [, context] of f.complete.mock.calls) {
      const tail = context.messages.at(-1);
      expect(tail).toMatchObject({ role: "system", content: expect.stringContaining("# Current idle check state") });
      const text = typeof tail?.content === "string" ? tail.content : "";
      expect(JSON.parse(text.split("Snapshot JSON: ")[1]!.split("\n")[0]!)).toEqual(state);
      expect(text).toContain("One-turn reply constraints");
      expect(text).toContain("Contextual initiative");
      expect(text).toContain("No explicit check-in request is required");
      expect(text).toContain("Avoid interruption");
      expect(text).toContain("an enabled snapshot does not revoke it");
      expect(text).toContain("An empty task/reminder list does not establish completion");
      expect(text).not.toContain(history[0].content);
      const envelope = context.messages.find(message => message.role === "user");
      expect(envelope && typeof envelope.content === "string" && JSON.parse(envelope.content).originalConversation).toEqual(history);
    }
    expect(data).toEqual(before);
  });
  it.each([false, true])("does not force speech for unfinished work, with reads=%s", async withReads => {
    const f = fixture(...(withReads ? [read("read_tasks"), read("read_reminders", "read-2")] : []), finish());
    const data = { ...input(), dispatchContext: dispatch(), readData: { tasks: [], reminders: [] },
      messages: [{ role: "user" as const, content: "Travel costs are checked; accommodation and meals are still unchecked." }] };
    expect(await run(f, data)).toMatchObject({ text: null, accounting: {
      modelRequests: withReads ? 3 : 1, readToolCalls: withReads ? 2 : 0,
    } });
    for (const [, context] of f.complete.mock.calls) {
      expect(context.systemPrompt).toContain("No explicit check-in request is required");
      expect(context.messages.at(-1)).toMatchObject({ content: expect.stringContaining("Avoid interruption") });
      expect(context.tools?.map(tool => tool.name)).toEqual(["read_tasks", "read_reminders"]);
    }
  });
  it.each(["paused", "waiting", "disabled", "wrong_session", "stale", "invalid_trigger"])("refuses invalid present dispatch state before provider I/O: %s", async variant => {
    const context = dispatch();
    if (variant === "paused") context.state.paused = true;
    if (variant === "waiting") context.state.waiting = true;
    if (variant === "disabled") context.state.enabled = false;
    if (variant === "wrong_session") context.state.sessionId = "another";
    if (variant === "stale") context.state.observedAt = "2026-12-31T12:00:00Z";
    const data = { ...input(), dispatchContext: variant === "invalid_trigger" ? { ...context, trigger: "owner-says-resume" } : context };
    const f = fixture(finish("Unexpected"));
    expect(await run(f, data)).toMatchObject({ error: "invalid_input", accounting: { modelRequests: 0 } });
    expect(f.complete).not.toHaveBeenCalled();
  });
  it("keeps missing legacy state unavailable instead of inferring it from history", async () => {
    const f = fixture(finish());
    expect(await run(f)).toMatchObject({ text: null });
    expect(f.complete.mock.calls[0][1].messages.at(-1)).toMatchObject({ content: expect.stringContaining("Current idle check state unavailable") });
  });
  it.each(["The debit is fully resolved; do not follow up.", "Cancel follow-up on the debit."])("retains latest completion/cancellation and accepts silence: %s", async latest => {
    const f = fixture(read("read_tasks"), finish());
    const data = { ...input(), dispatchContext: dispatch(), messages: [...input().messages, { role: "user" as const, content: latest }] };
    expect(await run(f, data)).toMatchObject({ text: null, accounting: { modelRequests: 2 } });
    const context = f.complete.mock.calls[1][1];
    expect(JSON.stringify(context.messages)).toContain(latest);
    expect(context.systemPrompt).toContain("completion, cancellation and stop requests");
  });
});
