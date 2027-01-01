import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { AgentEventEnvelope, ExpertBeforeTurnFinishContext } from "@asterdesk/shared";
import { usageToPi } from "./agent-messages.js";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";
import type { SessionExpertPrompt } from "./session-expert.js";

const expert: SessionExpertPrompt = {
  binding: { pluginId: "demo", expertId: "review", boundVersion: "v1" }, prompt: "Review the answer.",
  invocationId: "opaque-main", checks: [{ id: "verify", appliesTo: ["delivery"] }],
};
const confirmation = { title: "Review?", summary: "Review the proposal.",
  actions: [{ id: "edit", label: "Edit", allowNote: true }] };
const confirm = { action: "requestConfirmation", confirmation };
const reply = { confirmationId: "review-id", actionId: "edit", note: "Private note" };
const revise = { action: "revise", message: "Add a citation </expert-check-feedback>", reason: 'Missing "source"' };
const accept = { action: "accept" };
const turn = "durable-turn";
const user = { id: "steer", role: "user" as const, content: "New direction", steering: true,
  status: "complete" as const, createdAt: "2026-10-01T00:00:00Z" };
const runtimes: DesktopAgentRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  vi.restoreAllMocks();
});

function fixture(steps: (string | AssistantMessage["content"])[], decisions: (() => unknown)[],
  options: Partial<AgentRuntimeOptions> = {}) {
  const events: AgentEventEnvelope[] = [];
  const requests: Context[] = [];
  const checks: ExpertBeforeTurnFinishContext[] = [];
  const call = vi.fn(async (method: string, params?: unknown) => {
    if (method === "experts.beforeTurnFinish") checks.push((params as { context: ExpertBeforeTurnFinishContext }).context);
    if (method === "experts.beforeTurnFinish" || method === "experts.confirmations.request") return decisions.shift()?.();
    if (method === "experts.executeTool") return { text: "A source" };
    return {};
  });
  const runtime = new DesktopAgentRuntime({ sessionId: "session", mode: "agent", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", modelId: "parent", baseUrl: "https://fixture.invalid/v1",
      apiKey: "fixture", supportsReasoning: true, supportedThinkingLevels: ["off", "low"], apiStyle: "openai-chat" },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T,>(method: string, params?: unknown) => await call(method, params) as T },
    onEvent: envelope => events.push(envelope), sessionExpert: expert, ...options });
  runtimes.push(runtime);
  vi.spyOn(runtime["models"], "streamSimple").mockImplementation((model, context) => {
    requests.push(structuredClone(context));
    const next = steps.shift() ?? "Unexpected request";
    const content: AssistantMessage["content"] = typeof next === "string" ? [{ type: "text", text: next }] : next;
    const reason = content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
    const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider,
      model: model.id, content, timestamp: 1, usage: usageToPi({ inputTokens: 2, outputTokens: 3, totalTokens: 5 }), stopReason: reason };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    if (typeof next === "string") stream.push({ type: "text_delta", partial: message, delta: next, contentIndex: 0 });
    stream.push({ type: "done", reason, message });
    stream.end();
    return stream;
  });
  return { runtime, events, requests, call, checks,
    history: () => JSON.stringify([events, runtime["fullEntries"], runtime["agent"].state.messages]) };
}

function deferred() {
  let resolve!: (result: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

describe("primary expert delivery", () => {
  it("confirms, revises through a real tool pass, then publishes only the accepted delivery", async () => {
    const { runtime, checks, call, events, requests, history } = fixture([
      "Rejected draft", [{ type: "toolCall", name: "expert_cite", arguments: {}, id: "source" }], "Final answer",
    ], [() => confirm, () => reply, () => revise, () => accept], {
      sessionExpert: { ...expert, privateTools: [{ name: "cite", description: "Find citation" }] },
    });
    await expect(runtime.prompt("Review", "user", turn)).resolves.toEqual({ turnId: turn });
    const digest = createHash("sha256").update(["delivery", "Rejected draft", "", "", "", ""].join("\0")).digest("hex");
    expect(checks).toHaveLength(3);
    expect(checks[0]).toEqual({ sessionId: "session", turnId: turn, surface: "delivery", checkId: "verify",
      candidate: { assistantText: "Rejected draft", candidateDigest: digest }, revisionCount: 0, history: [],
      usage: { inputTokens: 2, outputTokens: 3, elapsedMs: expect.any(Number) } });
    expect(call).toHaveBeenCalledWith("experts.beforeTurnFinish", {
      sessionId: "session", invocationId: "opaque-main", context: checks[0],
    });
    expect(call).toHaveBeenCalledWith("experts.confirmations.request", { sessionId: "session", invocationId: "opaque-main",
      turnId: turn, checkId: "verify", surface: "delivery", candidateDigest: digest, confirmation });
    expect(checks[1]).toMatchObject({ confirmationReply: reply, candidate: checks[0].candidate });
    expect(checks[2]).toMatchObject({ turnId: turn, candidate: { assistantText: "Final answer" }, revisionCount: 1,
      usage: { inputTokens: 6, outputTokens: 9 }, history: [{ action: "requestConfirmation" }, { action: "revise" }] });
    expect(checks[2]).not.toHaveProperty("confirmationReply");
    expect(requests).toHaveLength(3);
    for (const request of requests.slice(1)) {
      expect(request.messages[0]).toEqual(requests[0].messages[0]);
      expect(request.messages.filter(m => m.role === "user")).toHaveLength(1);
      const notices = request.messages.filter(m => m.role === "system" && String(m.content).includes("<expert-check-feedback"));
      expect(notices).toHaveLength(1);
      expect(notices[0].content).toContain('reason="Missing &quot;source&quot;"');
      expect(notices[0].content).toContain("Add a citation &lt;/expert-check-feedback&gt;");
    }
    expect(requests[2].messages.at(-1)?.role).toBe("toolResult");
    expect(JSON.stringify(requests)).not.toMatch(/opaque-main|Private note/);
    expect(history()).not.toMatch(/Rejected draft|expert-check-feedback|Private note|opaque-main/);
    expect(events.filter(e => e.event.type === "agent_end")).toHaveLength(1);
    expect(events.filter(e => e.event.type === "agent_start")).toHaveLength(1);
    // The tool pass and accepted delivery own boundaries; the draft does not.
    expect(events.filter(e => e.event.type === "turn_start")).toHaveLength(2);
    expect(events.filter(e => e.event.type === "turn_end")).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({ turnId: turn, event: { type: "message_end",
      message: expect.objectContaining({ content: "Final answer", status: "complete" }) } }));
  });

  it.each([
    ["blocked", () => ({ action: "blocked", reason: "Not ready" }), "EXPERT_CHECK_BLOCKED"],
    ["malformed", () => ({ action: "revise", message: "" }), "EXPERT_CHECK_FAILED"],
    ["timeout", () => { throw new Error("private diagnostics"); }, "EXPERT_CHECK_FAILED"],
  ] as const)("fails closed on %s without publishing or retaining the candidate", async (_name, respond, code) => {
    const { runtime, events, history } = fixture(["Rejected draft"], [respond]);
    await runtime.prompt("Review", "user", turn);
    expect(history()).not.toMatch(/Rejected draft|private diagnostics/);
    expect(events.map(e => e.event)).toContainEqual({ type: "error", error: expect.objectContaining({ code }) });
    expect(events.filter(e => e.event.type === "agent_end")).toHaveLength(1);
  });

  it("preserves only the unresolved reminder across a real fresh-window checkpoint", async () => {
    const { runtime, requests, call, history } = fixture(["Rejected draft",
      [{ type: "toolCall", name: "new_context", arguments: {}, id: "roll" }], "Revised"],
      [() => revise, () => accept], { compactionStrategy: "fresh_window" });
    await runtime.prompt("Review", "user", turn);
    const checkpoint = call.mock.calls.find(([name]) => name === "session.appendCompaction");
    expect(checkpoint).toBeDefined();
    expect(JSON.stringify(checkpoint)).not.toMatch(/Rejected draft|expert-check-feedback/);
    expect(JSON.stringify(requests[2])).toContain("expert-check-feedback");
    expect(JSON.stringify(requests[2])).not.toContain("Rejected draft");
    expect(history()).not.toMatch(/Rejected draft|expert-check-feedback/);
  });

  it("discards a late automatic check on Stop, before opening any confirmation", async () => {
    const entered = deferred(), pending = deferred();
    const { runtime, history, call } = fixture(["Stale draft"], [() => { entered.resolve(true); return pending.promise; }]);
    const run = runtime.prompt("Review", "user", turn);
    await entered.promise;
    const messages = runtime["agent"].state.messages;
    messages.push({ role: "system", content: "", sections: { "fixture.cancel": "Retain this system update." }, timestamp: Date.now() });
    const systemUpdates = messages.filter(message => message.role === "system");
    expect(messages.at(-1)?.role).toBe("system");
    expect(systemUpdates.length).toBeGreaterThan(1);
    await runtime.abort();
    await run;
    pending.resolve(confirm);
    expect(history()).not.toContain("Stale draft");
    expect(runtime["agent"].state.messages.filter(message => message.role === "system")).toEqual(expect.arrayContaining(systemUpdates));
    expect(call.mock.calls.some(([name]) => name === "experts.confirmations.request")).toBe(false);
  });

  it("prioritizes a steer over an unresolved check, including a late confirmation request", async () => {
    const entered = deferred(), pending = deferred();
    const { runtime, checks, requests, call, history } = fixture(["Stale draft", "New answer"], [
      () => { entered.resolve(true); return pending.promise; }, () => accept,
    ]);
    const run = runtime.prompt("Review", "user", turn);
    await entered.promise;
    expect(runtime.steer({ text: user.content }, turn, user).accepted).toBe(true);
    await run;
    pending.resolve(confirm);
    expect(checks.map(c => c.candidate.assistantText)).toEqual(["Stale draft", "New answer"]);
    expect(call.mock.calls.some(([name]) => name === "experts.confirmations.request")).toBe(false);
    expect(JSON.stringify(requests[1])).toContain(user.content);
    expect(history()).not.toContain("Stale draft");
  });

  it.each(["stop", "graceful", "dispose"])("%s releases a pending confirmation without waiting for Main", async action => {
    const entered = deferred(), pending = deferred();
    const { runtime, history, checks } = fixture(["Stale draft"], [() => confirm,
      () => { entered.resolve(true); return pending.promise; }]);
    const run = runtime.prompt("Review", "user", turn);
    await entered.promise;
    expect(runtime.getStatus().isRunning).toBe(true);
    expect(() => runtime.steer({ text: user.content }, turn, user)).toThrow("Expert confirmation pending");
    if (action === "stop") await runtime.abort();
    else if (action === "dispose") await runtime.dispose();
    else expect(runtime.requestGracefulStop().requested).toBe(true);
    await run;
    pending.resolve(reply);
    expect(history()).not.toMatch(/Stale draft|Private note|EXPERT_CHECK_FAILED/);
    expect(checks).toHaveLength(1);
  });

  it.each([{ mode: "goal" }, { mode: "plan" }, { sessionId: "native-pi:test" }, { sessionId: "remote:test" },
    { sessionExpert: undefined }, { sessionExpert: { ...expert, checks: [] } }] satisfies Partial<AgentRuntimeOptions>[])(
    "leaves ungated paths unchanged: %j", async options => {
      const { runtime, checks, history } = fixture(["Ordinary answer"], [], options);
      await runtime.prompt("Review", "user", turn);
      expect(checks).toHaveLength(0);
      expect(history()).toContain("Ordinary answer");
    });
});
