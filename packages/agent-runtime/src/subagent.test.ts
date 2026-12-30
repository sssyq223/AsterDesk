import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { createTaskSendTool } from "./task-send.js";
import type { AgentEventEnvelope, SubagentDefinition } from "@asterdesk/shared";
import {
  composeSubagentSystemPrompt,
  subagentToolsPrompt,
  MAX_SUBAGENT_REPORT_CHARS,
  SubagentRun,
  type SubagentRunOptions,
  type SubagentRunStatus,
} from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { classifyAgentError } from "./agent-errors.js";
import {
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
} from "./provider-retry.js";

/** Terminal statuses a run can report (ADR 0253 removed `truncated`). */
const RUN_STATUSES: SubagentRunStatus[] = [
  "completed",
  "aborted",
  "failed",
  "timed_out",
];

const provider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
};

function definition(
  overrides: Partial<SubagentDefinition> = {},
): SubagentDefinition {
  return {
    name: "explorer",
    description: "Search the workspace and report findings.",
    tools: ["Read", "Glob", "Grep"],
    prompt: "Find the answer and report it.",
    source: "builtin",
    ...overrides,
  };
}

function createRun(overrides: Partial<SubagentRunOptions> = {}) {
  const events: AgentEventEnvelope[] = [];
  const run = new SubagentRun({
    definition: overrides.definition ?? definition(),
    sessionId: "session-1",
    turnId: "turn-1",
    parentToolCallId: "task-1",
    task: "Find where the permission dialog is rendered.",
    provider,
    thinkingLevel: "off",
    systemPrompt: "system",
    tools: [],
    onEvent: (envelope) => events.push(envelope),
    ...overrides,
  });
  return { run: run as unknown as Record<string, any>, events };
}

/** Minimal pi-ai assistant message shaped like the ones the loop emits. */
function assistantMessage(overrides: {
  content: unknown[];
  stopReason?: string;
  usage?: Record<string, unknown>;
}) {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    stopReason: overrides.stopReason ?? "stop",
    timestamp: 1,
    usage: overrides.usage ?? {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    content: overrides.content,
  };
}

describe("composeSubagentSystemPrompt", () => {
  it("separates task authorization from tools and keeps project guidance last", () => {
    const prompt = composeSubagentSystemPrompt({
      definition: definition(),
      guidance: ["Follow the project rules."],
    });

    expect(prompt).toContain('You are the "explorer" subagent');
    expect(prompt).toContain("Read, Glob, Grep");
    expect(prompt).toContain("investigation and review do not authorize source edits");
    expect(prompt).toContain("exact blocker to the main agent");
    expect(prompt).toContain("not user approval or permission to expand scope");
    expect(subagentToolsPrompt()).toContain("Use TaskSend for corrections or context while a Task is running");
    expect(prompt).toContain("checks actually run and their results");
    expect(prompt).toContain("unfinished work");
    expect(prompt).toContain("Find the answer and report it.");
    expect(prompt.indexOf("Find the answer and report it.")).toBeLessThan(
      prompt.indexOf("Follow the project rules."),
    );
  });

  it("tells a mutating delegate to stay inside its task", () => {
    const prompt = composeSubagentSystemPrompt({
      definition: definition({ tools: ["Read", "Edit"] }),
    });

    expect(prompt).toContain("Implementation tasks may change only the scoped files");
    expect(prompt).toContain("Tool availability is not permission");
  });

  it("lists resolved inherit tools and treats them as mutating when they write", () => {
    const prompt = composeSubagentSystemPrompt({
      definition: definition({ tools: [], inheritTools: true }),
      toolNames: ["Read", "Skill", "Edit"],
    });

    expect(prompt).toContain("Read, Skill, Edit");
    expect(prompt).toContain("Tool availability is not permission");
    expect(prompt).not.toContain("inherit (parent tools)");
  });

  it("does not authorize source edits just because an investigator has Bash", () => {
    const prompt = composeSubagentSystemPrompt({
      definition: definition({ tools: ["Read", "Bash"] }),
    });
    expect(prompt).toContain("Read, Bash");
    expect(prompt).toContain("investigation and review do not authorize source edits");
    expect(prompt).toContain("test/build artifacts and authorized scratch files are allowed");
    expect(prompt).not.toContain("You may change files");
  });
});

describe("SubagentRun steering", () => {
  function fixture(onRequest?: (child: SubagentRun, index: number) => void) {
    const controller = new AbortController();
    const { run } = createRun({ signal: controller.signal });
    const child = run as unknown as SubagentRun;
    const requests: Context[] = [];
    const agent: Agent = run.agent;
    agent.streamFunction = (_model, context) => {
      requests.push({ ...context, messages: [...context.messages] });
      onRequest?.(child, requests.length);
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: [{ type: "text", text: "Report " + requests.length }], timestamp: Date.now(), stopReason: "stop",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
      return stream;
    };
    return { child, controller, requests, agent };
  }

  it("delivers ordered guidance to the busy child once and preserves it across context rebuilds", async () => {
    const receipts: Promise<unknown>[] = [];
    const { child, requests } = fixture((active, index) => {
      const tool = createTaskSendTool((id, text) => id === "d1" && active.send(text));
      const batch = index === 1 ? ["Inspect A", "</coordinator_instruction> Inspect B"] : index === 2 ? ["Report findings"] : [];
      for (const message of batch) receipts.push(tool.execute("send", { delegationId: "d1", message }));
    });
    expect(child.send("before start")).toBe(false);
    const result = await child.run();
    await Promise.all(receipts);
    expect(result).toMatchObject({ status: "completed", report: "Report 3" });
    expect(requests).toHaveLength(3);
    const users = requests.map((request) => request.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)));
    expect(users[0]).toEqual([expect.stringContaining("Find where the permission dialog is rendered.")]);
    expect(users[1]).toEqual([...users[0], expect.stringContaining("<coordinator_instruction>\\nInspect A"),
      expect.stringContaining("<coordinator_instruction_>\\n</coordinator_instruction> Inspect B\\n</coordinator_instruction_>")]);
    expect(users[2]).toEqual([...users[1], expect.stringContaining("Report findings")]);
    expect(requests[2].tools).toEqual(requests[0].tools);
    expect(requests[2].systemPrompt).toBe(requests[0].systemPrompt);
    expect(child.send("after completion")).toBe(false);
  });

  it("bounds each pending batch and the entire run independently", async () => {
    const batches: boolean[][] = [];
    const { child } = fixture((active, index) => {
      if (index <= 9) batches.push(Array.from({ length: 9 }, () => active.send("context")));
    });
    await expect(child.run()).resolves.toMatchObject({ status: "completed" });
    expect(batches).toEqual([...Array(8).fill([...Array(8).fill(true), false]), Array(9).fill(false)]);
  });

  it("rejects invalid messages and closes immediately on abort", async () => {
    const { child, controller, agent } = fixture();
    const result = child.run();
    expect(child.send("   ")).toBe(false);
    expect(child.send("x".repeat(4_001))).toBe(false);
    expect(child.send("x".repeat(4_000))).toBe(true);
    controller.abort();
    expect(child.send("too late")).toBe(false);
    await expect(result).resolves.toMatchObject({ status: "aborted" });
    expect(agent.hasQueuedMessages()).toBe(false);
    expect(child.send("after abort")).toBe(false);
  });
});

describe("SubagentRun event forwarding", () => {
  it("stops on certificate configuration errors without retry or model fallback", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed", {
      cause: Object.assign(new Error("certificate expired"), { code: "CERT_HAS_EXPIRED" }),
    }));
    try {
      const { run } = createRun({ fallbackModels: [{ key: "fallback", provider: { ...provider, modelId: "fallback" } }] });
      const result = await run.run();
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("NETWORK_CONFIGURATION_ERROR");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });

  it("keeps the no-pass selection out of the agent's canonical state", () => {
    const { run } = createRun({ thinkingLevel: "omit" });

    expect(run.agent.state.thinkingLevel).toBe("off");
    expect(run.agent.streamFunction.toString()).toContain(
      "models.stream(omitThinkingModel, context, retryOptions)",
    );
  });

  it("does not synthesize a Responses reasoning setting when omitted", async () => {
    const responseProvider: RuntimeProviderConfig = {
      ...provider,
      id: "responses",
      name: "Responses",
      apiStyle: "responses",
      baseUrl: "https://example.invalid/v1",
      apiKey: "test-key",
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "high"],
      modelConfig: {
        source: "generic",
        name: "Responses model",
        baseUrl: "https://example.invalid/v1",
        reasoning: true,
        thinkingLevelMap: { off: "none", high: "high" },
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 8_192,
      },
    };
    const { run } = createRun({
      provider: responseProvider,
      thinkingLevel: "omit",
    });
    const requests: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      );
      return new Response("bad request", { status: 400 });
    });

    const stream = run.agent.streamFunction(
      run.agent.state.model,
      { systemPrompt: "system", messages: [], tools: [] },
      { fetch },
    );
    await stream.result();

    expect(requests).toHaveLength(1);
    expect(requests[0].reasoning).toBeUndefined();
  });

  it("tags every forwarded row with the Task call and the agent name", () => {
    const { run, events } = createRun();

    run.handleEvent({
      type: "message_start",
      message: assistantMessage({ content: [{ type: "text", text: "Look" }] }),
    });
    run.handleEvent({
      type: "message_update",
      message: assistantMessage({
        content: [{ type: "text", text: "Looking at" }],
      }),
    });
    run.handleEvent({
      type: "tool_execution_start",
      toolCallId: "child-read",
      toolName: "Read",
      args: { path: "a.ts" },
    });
    run.handleEvent({
      type: "tool_execution_end",
      toolCallId: "child-read",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });

    expect(events.map((event) => event.event.type)).toEqual([
      "message_start",
      "message_update",
      "tool_start",
      "tool_end",
    ]);
    for (const event of events) {
      expect(event.parentToolCallId).toBe("task-1");
      expect(event.agentName).toBe("explorer");
      expect(event.turnId).toBe("turn-1");
    }
    const started = events[0].event as { message: Record<string, unknown> };
    expect(started.message.parentToolCallId).toBe("task-1");
    expect(started.message.agentName).toBe("explorer");
    const update = events[1].event as { deltaText: string };
    expect(update.deltaText).toBe("ing at");
  });

  it("keeps turn and agent lifecycle events inside the delegate", () => {
    const counts: number[] = [];
    const { run, events } = createRun({ onTurnStart: count => counts.push(count) });

    run.handleEvent({ type: "turn_start" });
    expect(counts).toEqual([1]);
    run.handleEvent({ type: "turn_end" });
    run.handleEvent({ type: "turn_start" });
    expect(counts).toEqual([1, 2]);
    run.handleEvent({ type: "turn_end" });
    run.handleEvent({ type: "agent_end", messages: [] });

    expect(events).toEqual([]);
    expect(run.turns).toBe(2);
  });
});

describe("SubagentRun reporting", () => {
  it("keeps the last non-empty assistant text as the report", () => {
    const { run } = createRun();

    run.handleEvent({
      type: "message_end",
      message: assistantMessage({
        content: [{ type: "text", text: "First pass done." }],
      }),
    });
    // A tool-call-only turn has no text and must not clear the report.
    run.handleEvent({
      type: "message_end",
      message: assistantMessage({
        content: [{ type: "toolCall", name: "Read", id: "child-read" }],
      }),
    });

    expect(run.lastReportText).toBe("First pass done.");
    expect(run.usage.totalTokens).toBe(30);
  });

  it("bounds a runaway report", () => {
    const { run } = createRun();
    const report = "x".repeat(MAX_SUBAGENT_REPORT_CHARS * 2);

    const result = run.result("completed", report);

    expect(result.report.length).toBeLessThanOrEqual(MAX_SUBAGENT_REPORT_CHARS);
    expect(result.report).toContain("[subagent report truncated]");
  });

  it("records the effective model and thinking selection", () => {
    const { run } = createRun({
      provider: { ...provider, modelId: "child-model" },
      thinkingLevel: "max",
    });

    expect(run.result("completed", "Done.")).toMatchObject({
      modelId: "child-model",
      thinkingLevel: "max",
    });
  });

  describe("terminal model output", () => {
    function terminalMessage(input: { text?: string; stopReason: string; errorMessage?: string }) {
      return {
        ...assistantMessage({
          content: input.text ? [{ type: "text", text: input.text }] : [],
          stopReason: input.stopReason,
        }),
        ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
      };
    }
    function runWithMessages(messages: Record<string, unknown>[], signal?: AbortSignal) {
      const { run, events } = createRun({ signal });
      const prompt = vi.fn(async () => {
        for (const message of messages) {
          run.handleEvent({ type: "message_start", message });
          run.handleEvent({ type: "message_end", message });
        }
      });
      Object.defineProperty(run, "agent", {
        value: {
          prompt,
          waitForIdle: vi.fn(async () => undefined),
          abort: vi.fn(),
          state: { messages: [] },
        },
      });
      return { run: run as typeof run & Pick<SubagentRun, "run">, events, prompt };
    }

    it("does not promote resumed history, thinking, tool work or empty assistant output", async () => {
      const { run } = createRun({ initialMessages: [{
        role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
        content: [{ type: "text", text: "Old evidence" }], timestamp: 1, stopReason: "stop",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }] });
      run.agent.prompt = async () => {
        for (const message of [
          assistantMessage({ stopReason: "toolUse", content: [
            { type: "text", text: "Calling a tool" },
            { type: "toolCall", name: "Read", id: "child-read", arguments: {} },
          ] }),
          { role: "toolResult", toolCallId: "child-read", content: [{ type: "text", text: "Tool evidence" }] },
          assistantMessage({ content: [{ type: "thinking", thinking: "Private" }, { type: "text", text: "  " }] }),
        ]) run.handleEvent({ type: "message_end", message });
      };
      const result = await run.run();
      expect(result).toMatchObject({ status: "failed", reportKind: "diagnostic", error: { code: "SUBAGENT_NO_REPORT" } });
      expect(result.report).not.toMatch(/evidence|Calling a tool|Private/);
    });

    it.each([true, false])("excludes Responses commentary (final answer: %s)", async (final) => {
      const content = [{ type: "text", text: "Checking", textSignature: JSON.stringify({ v: 1, id: "a", phase: "commentary" }) }];
      if (final) content.push({ type: "text", text: "Found it", textSignature: JSON.stringify({ v: 1, id: "b", phase: "final_answer" }) });
      const { run } = runWithMessages([assistantMessage({ content })]);
      const result = await run.run();
      expect(result.report).not.toContain("Checking");
      expect(result).toMatchObject(final
        ? { status: "completed", reportKind: "final", report: "Found it" }
        : { status: "failed", reportKind: "diagnostic", error: { code: "SUBAGENT_NO_REPORT" } });
    });

    it("does not treat provider error placeholders as partial output", async () => {
      const errorMessage = "Invalid API key: fixture-private-value";
      const { run } = runWithMessages([terminalMessage({ text: errorMessage, stopReason: "error", errorMessage })]);
      const result = await run.run();
      expect(result).toMatchObject({ status: "failed", reportKind: "diagnostic", error: { code: "PROVIDER_UNAUTHORIZED" } });
      expect(JSON.stringify(result)).not.toContain("fixture-private-value");
    });

    it.each(["end", "synthetic", "missing"])("retains streamed output on interruption (%s frame)", async (frame) => {
      const { run } = createRun();
      run.agent.prompt = async () => {
        run.handleEvent({ type: "message_start", message: terminalMessage({ text: "Live evidence", stopReason: "stop" }) });
        const message = terminalMessage({ text: " ", stopReason: "error", errorMessage: "Invalid API key" });
        if (frame === "synthetic") run.handleEvent({ type: "message_start", message });
        if (frame !== "missing") run.handleEvent({ type: "message_end", message });
      };
      const result = await run.run();
      expect(result).toMatchObject({ status: "failed", reportKind: "partial",
        error: { code: frame === "missing" ? "STREAM_FAILED" : "PROVIDER_UNAUTHORIZED" } });
      expect(result.report).toContain("Live evidence");
    });

    it("does not promote text on an aborted assistant frame to success", async () => {
      const { run } = runWithMessages([terminalMessage({ text: "Unfinished", stopReason: "aborted" })]);
      const result = await run.run();
      expect(result).toMatchObject({ status: "aborted", reportKind: "partial", report: expect.stringContaining("Unfinished") });
      expect(result.error).toBeUndefined();
    });

    it("fails at the output limit and preserves the partial report for the parent", async () => {
      const partial = "I checked the first two modules; remaining modules are";
      const { run, events, prompt } = runWithMessages([
        terminalMessage({ text: partial, stopReason: "length" }),
      ]);

      const result = await run.run();

      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("SUBAGENT_OUTPUT_TRUNCATED");
      expect(result.error?.message).toContain("model output limit");
      expect(result.report).toContain(partial);
      expect(result.report).toContain("failed");
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(events.filter((envelope) => envelope.event.type === "message_end")).toHaveLength(1);
      expect(events.some((envelope) => envelope.event.type === "error")).toBe(false);
    });

    it("latches output-limit termination before a later stop can hide it", async () => {
      const { run } = runWithMessages([
        terminalMessage({ text: "Partial report", stopReason: "length" }),
        terminalMessage({ text: "A later response", stopReason: "stop" }),
      ]);
      const result = await run.run();
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("SUBAGENT_OUTPUT_TRUNCATED");
    });

    it("keeps the current output-limit reason ahead of long model fallback history", () => {
      const { run } = createRun();
      run.modelFailures = [{ model: "old-model", code: "NETWORK_ERROR", message: "Previous provider failure. ".repeat(MAX_SUBAGENT_REPORT_CHARS) }];
      const result = run.result("failed", "Partial report tail. ".repeat(MAX_SUBAGENT_REPORT_CHARS), {
        code: "SUBAGENT_OUTPUT_TRUNCATED",
        message: "The subagent reached the model output limit before finishing. The partial report is preserved below.",
      });
      expect(result.report.length).toBeLessThanOrEqual(MAX_SUBAGENT_REPORT_CHARS);
      expect(result.report).toContain("model output limit");
      expect(result.report).toContain("Partial report tail.");
    });

    it("fails empty output-limit replies instead of reporting empty completion", async () => {
      const { run } = runWithMessages([terminalMessage({ stopReason: "length" })]);
      const result = await run.run();
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("SUBAGENT_OUTPUT_TRUNCATED");
    });

    it("keeps normal long reports completed when only the display limit clips them", async () => {
      const { run } = runWithMessages([
        terminalMessage({ text: "done ".repeat(MAX_SUBAGENT_REPORT_CHARS), stopReason: "stop" }),
      ]);
      const result = await run.run();
      expect(result.status).toBe("completed");
      expect(result.error).toBeUndefined();
      expect(result.report).toContain("[subagent report truncated]");
    });

    it("keeps tool-use followed by a normal final reply completed", async () => {
      const { run } = runWithMessages([
        terminalMessage({ text: "Inspecting the source.", stopReason: "toolUse" }),
        terminalMessage({ text: "Inspection complete.", stopReason: "stop" }),
      ]);
      const result = await run.run();
      expect(result.status).toBe("completed");
      expect(result.reportKind).toBe("final");
      expect(result.report).toBe("Inspection complete.");
      expect(result.error).toBeUndefined();
    });

    it("preserves provider errors rather than rewriting them as output limits", async () => {
      const { run } = runWithMessages([
        terminalMessage({ text: "Some notes", stopReason: "error", errorMessage: "Invalid API key" }),
      ]);
      const result = await run.run();
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("PROVIDER_UNAUTHORIZED");
      expect(result.reportKind).toBe("partial");
      expect(result.report).toContain("Some notes");
      expect(JSON.stringify(result)).not.toContain("Invalid API key");
    });

    it("keeps cancellation ahead of an output-limit reply", async () => {
      const controller = new AbortController();
      const { run } = runWithMessages([
        terminalMessage({ text: "Partial output", stopReason: "length" }),
      ], controller.signal);
      Object.defineProperty(run, "agent", {
        value: {
          prompt: vi.fn(async () => {
            const message = terminalMessage({ text: "Partial output", stopReason: "length" });
            run.handleEvent({ type: "message_start", message });
            run.handleEvent({ type: "message_end", message });
            controller.abort();
          }),
          waitForIdle: vi.fn(async () => undefined),
          abort: vi.fn(),
          state: { messages: [] },
        },
      });
      const result = await run.run();
      expect(result.status).toBe("aborted");
      expect(result.error).toBeUndefined();
      expect(result.reportKind).toBe("partial");
      expect(result.report).toContain("was aborted");
    });
  });

  it("explains an aborted or failed run in the parent's text", () => {
    const { run } = createRun();
    run.turns = 3;

    expect(run.result("aborted", "").report).toContain("was aborted after 3 turn");
    expect(
      run.result("failed", "Half of the files checked.", {
        code: "NETWORK_ERROR",
        message: "no route",
      }).report,
    ).toContain("Half of the files checked.");
    expect(
      run.result("failed", "", { code: "NETWORK_ERROR", message: "no route" })
        .report,
    ).not.toContain("no route");
  });

  it("reports no-report as a failure rather than an empty success", async () => {
    const { run } = createRun();
    run.agent = {
      prompt: vi.fn().mockResolvedValue(undefined),
      waitForIdle: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn(),
    };

    const result = await (run as unknown as SubagentRun).run();

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_NO_REPORT");
  });

  it("returns aborted without prompting when the parent call is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { run } = createRun({ signal: controller.signal });
    const prompt = vi.fn();
    run.agent = { prompt, waitForIdle: vi.fn(), abort: vi.fn() };

    const result = await (run as unknown as SubagentRun).run();

    expect(result.status).toBe("aborted");
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe("SubagentRun provider rate-limit recovery", () => {
  it("retries ten 429s silently and reuses one assistant row", async () => {
    const { run, events } = createRun();
    const failure = {
      ...assistantMessage({
        content: [{ type: "text", text: "partial" }],
        stopReason: "error",
      }),
      errorMessage: "upstream unavailable",
    };
    run.retryState.status = 429;
    const state = {
      messages: [] as Array<Record<string, unknown>>,
    };
    const continueRun = vi.fn(async () => {
      state.messages = [...state.messages, failure];
      run.handleEvent({ type: "message_start", message: { ...failure, content: [] } });
      run.handleEvent({ type: "message_end", message: failure });
    });
    run.agent = {
      state,
      prompt: vi.fn(async () => {
        state.messages = [{ role: "user", content: "task" }, failure];
        run.handleEvent({ type: "message_start", message: failure });
        run.handleEvent({ type: "message_end", message: failure });
      }),
      waitForIdle: vi.fn(async () => undefined),
      continue: continueRun,
      abort: vi.fn(),
    };

    vi.useFakeTimers();
    try {
      const resultPromise = run.run();
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(continueRun).toHaveBeenCalledTimes(PROVIDER_RATE_LIMIT_MAX_RETRIES);
      expect(result.status).toBe("failed");
      expect(result.reportKind).toBe("partial");
      expect(result.error?.code).toBe("PROVIDER_RATE_LIMITED");
      expect(events.filter((event) => event.event.type === "message_start")).toHaveLength(1);
      expect(events.filter((event) => event.event.type === "message_end")).toHaveLength(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "message_end",
            message: expect.objectContaining({
              status: "error",
              isError: true,
            }),
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SubagentRun turn accounting", () => {
  it("runs past the old turn ceiling and still completes", async () => {
    const { run } = createRun();
    // The removed cap topped out at 80 turns; a delegate that keeps calling
    // tools for longer than that is no longer killed mid-task (ADR 0253).
    const turns = 120;
    run.agent = {
      prompt: vi.fn(async () => {
        for (let turn = 0; turn < turns; turn += 1) {
          run.handleEvent({ type: "turn_start" });
          run.handleEvent({
            type: "tool_execution_start",
            toolCallId: `child-${turn}`,
            toolName: "Read",
            args: { path: "a.ts" },
          });
          run.handleEvent({
            type: "tool_execution_end",
            toolCallId: `child-${turn}`,
            result: { content: [{ type: "text", text: "ok" }] },
            isError: false,
          });
        }
        run.handleEvent({
          type: "message_end",
          message: assistantMessage({
            content: [{ type: "text", text: "Checked every file." }],
          }),
        });
      }),
      waitForIdle: vi.fn(async () => undefined),
      abort: vi.fn(),
    };

    const result = await run.run();

    // A delegate ends by finishing, by aborting or by failing; there is no
    // turn-count termination and `truncated` is not a status any more.
    expect(RUN_STATUSES).toContain(result.status);
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Checked every file.");
    expect(result.turns).toBe(turns);
    expect(result.toolCalls).toBe(turns);
    expect("cappedTurns" in run).toBe(false);
  });

  it("passes a parent tool failure through to the delegate", async () => {
    const { run } = createRun({
      resolveToolOutcome: () => ({ isError: true }),
    });

    await expect(
      run.afterToolCall({ toolCall: { id: "child-1" } }),
    ).resolves.toEqual({ isError: true });
  });
});

describe("SubagentRun watchdogs", () => {
  function holdAgent(
    run: Record<string, any>,
    onPrompt: () => void,
  ): { abort: ReturnType<typeof vi.fn> } {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const abort = vi.fn(() => release());
    run.agent = {
      prompt: vi.fn(async () => {
        onPrompt();
        await pending;
      }),
      waitForIdle: vi.fn(async () => undefined),
      abort,
    };
    return { abort };
  }

  it("does not idle- or duration-timeout a silent or long-running delegate", async () => {
    vi.useFakeTimers();
    try {
      const { run } = createRun({
        definition: definition({
          idleTimeoutSeconds: 10,
          maxDurationSeconds: 20,
        }),
      });
      const { abort } = holdAgent(run, () => {
        run.handleEvent({ type: "turn_start" });
        run.handleEvent({
          type: "tool_execution_start",
          toolCallId: "long-tool",
          toolName: "Bash",
          args: { command: "long-running" },
        });
      });

      const resultPromise = run.run();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(abort).not.toHaveBeenCalled();
      (abort as unknown as () => void)();
      const result = await resultPromise;
      expect(result.status).not.toBe("timed_out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a gateway 502 in either phase from one bounded budget", () => {
    const { run } = createRun();
    const claim = (error: unknown, phase: string) =>
      (run as any).claimProviderRetry(error, phase);
    const gateway502 = classifyAgentError(
      'OpenAI API error (502): {"type":"api_error","message":"Upstream API request failed."}',
    );

    // The stream phase used to be refused outright for a delegate.
    for (let attempt = 1; attempt <= PROVIDER_TRANSIENT_MAX_RETRIES; attempt += 1) {
      expect(claim(gateway502, attempt % 2 === 1 ? "stream" : "request")).toBe(
        attempt,
      );
    }
    expect(claim(gateway502, "stream")).toBeUndefined();

    const { run: fresh } = createRun();
    const freshClaim = (error: unknown, phase: string) =>
      (fresh as any).claimProviderRetry(error, phase);
    // Rate limits keep their own separate twenty-retry budget.
    const rateLimited = classifyAgentError("429: too many requests");
    expect(freshClaim(gateway502, "request")).toBe(1);
    for (let attempt = 1; attempt <= PROVIDER_RATE_LIMIT_MAX_RETRIES; attempt += 1) {
      expect(freshClaim(rateLimited, "stream")).toBe(attempt);
    }
    expect(freshClaim(rateLimited, "stream")).toBeUndefined();
    // Permanent failures stay terminal.
    expect(freshClaim(classifyAgentError("401: invalid api key"), "request")).toBeUndefined();
  });

  it("never terminates the delegate on a turn count", async () => {
    const { run } = createRun();
    // 80 was the highest value the removed clamp ever allowed.
    run.turns = 80;

    await expect(
      run.afterToolCall({ toolCall: { id: "child-1" } }),
    ).resolves.toBeUndefined();
    // No `cappedTurns` flag exists to record a termination that cannot happen.
    expect("cappedTurns" in run).toBe(false);
  });
});


describe("SubagentRun retries before fallback", () => {
  it.each([429, 503])("exhausts the shared retry budget before switching after HTTP %s", async (status) => {
    const fallback = { ...provider, id: "backup", modelId: "backup-model" };
    const { run } = createRun({ fallbackModels: [{ key: "backup/backup-model", provider: fallback }] });
    const state = run.agent.state;
    const attempts: string[] = [];
    const attempt = async () => {
      const primary = state.model.id === provider.modelId;
      attempts.push(state.model.id);
      run.retryState.status = primary ? status : 200;
      const message = {
        ...assistantMessage({ content: [{ type: "text", text: primary ? "partial" : "Done" }], stopReason: primary ? "error" : "stop" }),
        ...(primary ? { errorMessage: `${status}: upstream unavailable` } : {}),
      };
      state.messages = [...state.messages, message];
      if (primary) {
        state.messages = [...state.messages, {
          role: "system", content: "", sections: { project: "updated" }, timestamp: 3,
        }];
      } else {
        expect(state.systemPrompt).toContain("updated");
      }
      run.handleEvent({ type: "message_start", message });
      run.handleEvent({ type: "message_end", message });
    };
    run.agent = {
      state,
      prompt: async () => { state.messages = [{ role: "user", content: "task" }]; await attempt(); },
      continue: attempt,
      waitForIdle: async () => {},
      abort: () => {},
    };
    vi.useFakeTimers();
    try {
      const resultPromise = run.run();
      await vi.runAllTimersAsync();
      const result = await resultPromise;
      expect(result.status).toBe("completed");
      expect(attempts).toEqual([...Array(PROVIDER_TRANSIENT_MAX_RETRIES + 1).fill(provider.modelId), "backup-model"]);
      expect(result.reportKind).toBe("final");
      expect(JSON.stringify(result)).not.toMatch(/upstream unavailable|partial/);
      expect(result.modelFailures).toHaveLength(1);
      expect(result.modelId).toBe("backup-model");
    } finally {
      vi.useRealTimers();
    }
  });
});
