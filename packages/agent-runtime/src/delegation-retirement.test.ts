import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentEventEnvelope, SubagentDefinition } from "@asterdesk/shared";
import { DesktopAgentRuntime, type DelegationRecord, type RuntimeProviderConfig } from "./runtime.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", modelId: "parent", apiKey: "", authKind: "none",
  baseUrl: "https://fixture.invalid/v1", apiStyle: "openai-chat",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const explorer: SubagentDefinition = {
  name: "explorer", description: "Read and report", tools: ["Read"],
  prompt: "Report findings", source: "builtin",
  model: { providerId: "fixture", modelId: "child" },
};

function setup(call = vi.fn(async (_method: string, _params: unknown): Promise<unknown> => undefined), definition = explorer) {
  const events: AgentEventEnvelope[] = [];
  const runtime = new DesktopAgentRuntime({
    host: { call, onNotification: () => () => {} } as never,
    sessionId: "retirement-fixture", mode: "agent", provider, thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: [definition], subagentProviders: { "fixture/child": { ...provider, modelId: "child" } },
    onEvent: (event) => events.push(event),
  });
  const internal = runtime as unknown as { agent: Agent; delegations: Map<string, DelegationRecord>; subagentOverrideProviders: Record<string, RuntimeProviderConfig> };
  const task = () => internal.agent.state.tools.find((tool) => tool.name === "Task")!;
  const respond = (content: AssistantMessage["content"]) => {
    internal.agent.streamFunction = () => {
      const toolUse = content.some((part) => part.type === "toolCall");
      const message: AssistantMessage = {
        role: "assistant", api: "openai-completions", provider: "fixture", model: "parent",
        content, stopReason: toolUse ? "toolUse" : "stop", timestamp: 1,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: "done", reason: toolUse ? "toolUse" : "stop", message }); stream.end(); });
      return stream;
    };
  };
  respond([{ type: "text", text: "Ready." }]);
  return { runtime, internal, task, respond, events };
}

function childResponse(tool: boolean | "Bash" = false) {
  const delta = tool
    ? { tool_calls: [{ index: 0, id: "child-read", type: "function", function: { name: tool === "Bash" ? "Bash" : "Read", arguments: JSON.stringify(tool === "Bash" ? { command: "echo fixture" } : { path: "fixture.txt" }) } }] }
    : { content: "Read complete." };
  return new Response([
    { delta: { role: "assistant", ...delta }, finish_reason: null },
    { delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
  ].map((choice) => `data: ${JSON.stringify({ id: "fixture", model: "child", choices: [{ index: 0, ...choice }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

describe("UP-11 delegation retirement", () => {
  it("joins real child cleanup, coalesces Stop, and only resumes history in a deliberate later turn", async () => {
    const entered = deferred<void>();
    const cleanup = deferred<void>();
    const host = vi.fn(async (method: string): Promise<unknown> => {
      if (method !== "tools.execute") return undefined;
      entered.resolve();
      await cleanup.promise;
      return { ok: true, content: "original child result" };
    });
    const { runtime, internal, respond, events } = setup(host);
    const childRequests: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      childRequests.push(String(init?.body));
      return childResponse(childRequests.length === 1);
    });
    let resume: string | undefined;
    let parentRequests = 0;

    internal.agent.streamFunction = (...args) => {
      parentRequests++;
      respond(parentRequests === 1 ? [{ type: "toolCall", id: resume ? "resume-task" : "first-task", name: "Task", arguments: {
        agent: "explorer", task: resume ? "Continue the earlier work." : "Read fixture.txt.", ...(resume ? { resume } : {}),
      } }] : [{ type: "text", text: "Integrated." }]);
      const stream = internal.agent.streamFunction!(...args);
      internal.agent.streamFunction = parentDriver;
      return stream;
    };
    const parentDriver = internal.agent.streamFunction;

    const run = runtime.prompt("Read with a delegate", undefined, "first-turn");
    let stop: Promise<void> | undefined;
    let again: Promise<void> | undefined;
    try {
      await entered.promise;
      const record = [...internal.delegations.values()][0];
      resume = record.delegationId;
      const beforeStop = events.length;
      let stopped = false;
      stop = runtime.abort().then(() => { stopped = true; });
      again = runtime.abort();
      await flush();
      expect(stopped).toBe(false);
      expect(runtime.getStatus().isRunning).toBe(true);
      expect(record.status).toBe("running");
      expect(events.slice(beforeStop).some(({ event }) => event.type === "agent_end" || (event.type === "status" && !event.status.isRunning))).toBe(false);
      await expect(runtime.prompt("Too early")).rejects.toMatchObject({ errorCode: "AGENT_BUSY" });
      cleanup.resolve();
      await Promise.all([stop, again, run, runtime.waitForSettlement()]);
      expect(record.status).toBe("aborted");
      expect(runtime.getStatus()).toMatchObject({ isRunning: false });
      expect(runtime.getStatus().runningSubagents).toBeUndefined();
      expect(childRequests).toHaveLength(1);
      expect(events.slice(beforeStop).filter(({ event }) => event.type === "agent_end")).toHaveLength(1);
      const settledTasks = events.filter(({ event }) => event.type === "message_end" && event.message.id === "first-task" && JSON.stringify(event.message.toolResult).includes('"status":"aborted"'));
      expect(settledTasks).toHaveLength(1);
      const stale = await internal.agent.state.tools.find((tool) => tool.name === "Task")!.execute("stale-resume", { agent: "explorer", task: "Not a new turn", resume }, undefined);
      expect(stale.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringMatching(/cancel|abort|no longer/i) })]));
      parentRequests = 0;
      await runtime.prompt("Deliberately continue", undefined, "second-turn");
      expect(childRequests).toHaveLength(2);
      expect(childRequests[1]).toContain("Read fixture.txt.");
      expect(childRequests[1]).toContain("Continue the earlier work.");
      expect([...internal.delegations.values()].at(-1)).toMatchObject({ status: "completed", resumedFrom: resume, delegateSessionId: resume });
    } finally {
      cleanup.resolve();
      await Promise.all([stop, again, run]);
      await runtime.dispose();
      fetch.mockRestore();
    }
  });

  it("graceful Stop at an active main tool boundary aborts its child without another parent request", async () => {
    const parentEntered = deferred<void>();
    const parentDone = deferred<void>();
    const childEntered = deferred<void>();
    const childDone = deferred<void>();
    const host = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      const args = params as { toolCallId?: string };
      if (method === "tools.exec.begin") return { scope: "fixture-scope" };
      if (method === "tools.abort" && args.toolCallId === "child-read") {
        childDone.resolve();
        return { ok: true };
      }
      if (method !== "tools.execute") return undefined;
      if (args.toolCallId === "main-read/read/1") {
        parentEntered.resolve();
        await parentDone.promise;
      } else {
        childEntered.resolve();
        await childDone.promise;
      }
      return { ok: true, content: "Fixture tool finished." };
    });
    const { runtime, internal, respond, events } = setup(host, { ...explorer, tools: ["Bash"] });
    let childRequests = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => childResponse(++childRequests === 1 ? "Bash" : false));
    let requests = 0;
    internal.agent.streamFunction = (...args) => {
      requests++;
      respond(requests === 1 ? [{ type: "toolCall", id: "graceful-task", name: "Task", arguments: { agent: "explorer", task: "Run fixture command" } }]
        : requests === 2 ? [{ type: "toolCall", id: "main-read", name: "exec", arguments: { code: 'text(await tools.Read({path:"main.txt"}));' } }]
        : [{ type: "text", text: "Unexpected continuation." }]);
      const stream = internal.agent.streamFunction!(...args);
      internal.agent.streamFunction = driver;
      return stream;
    };
    const driver = internal.agent.streamFunction;
    const run = runtime.prompt("Delegate, then read", undefined, "graceful-turn");
    try {
      await Promise.all([parentEntered.promise, childEntered.promise]);
      const record = [...internal.delegations.values()][0];
      const beforeStop = events.length;
      expect(runtime.requestGracefulStop()).toEqual({ requested: true });
      await flush();
      expect(events.slice(beforeStop).some(({ event }) => event.type === "agent_end")).toBe(false);
      expect(requests).toBe(2);
      parentDone.resolve();
      // The broken path suspends on the child instead of stopping it. Release
      // that child after observing the boundary so even the red run can finish.
      await vi.waitFor(() => expect(record.status === "aborted" || runtime.getStatus().activity?.phase === "waiting-subagents").toBe(true));
      childDone.resolve();
      await run;
      await runtime.waitForSettlement();
      expect(record.status).toBe("aborted");
      expect(requests).toBe(2);
      expect(runtime.getStatus().isRunning).toBe(false);
      expect(events.slice(beforeStop).filter(({ event }) => event.type === "agent_end")).toHaveLength(1);
      expect(host.mock.calls.some(([method, params]) => method === "tools.abort" && (params as { toolCallId?: string }).toolCallId === "child-read")).toBe(true);
      expect(childRequests).toBe(1);
      expect(events.slice(beforeStop).filter(({ parentToolCallId, event }) => !parentToolCallId && (event.type === "turn_end" || event.type === "agent_end")).map(({ event }) => event.type)).toEqual(["turn_end", "agent_end"]);
    } finally {
      parentDone.resolve(); childDone.resolve();
      await runtime.abort();
      await run;
      await runtime.dispose();
      fetch.mockRestore();
    }
  });

  it.each([false, true])("abort after a child report resumes main waits for main and child cleanup (sibling=%s)", async (sibling) => {
    const childRequested = deferred<void>();
    const childReport = deferred<void>();
    const parentEntered = deferred<void>();
    const parentResult = deferred<void>();
    const cancelEntered = deferred<void>();
    const cancelDone = deferred<void>();
    const siblingEntered = deferred<void>();
    const siblingResult = deferred<void>();
    const siblingCancelEntered = deferred<void>();
    const siblingCancelDone = deferred<void>();
    const order: string[] = [];
    const host = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      const isSibling = (params as { toolCallId?: string }).toolCallId === "child-read";
      if (method === "tools.execute") {
        (isSibling ? siblingEntered : parentEntered).resolve();
        await (isSibling ? siblingResult : parentResult).promise;
        order.push(isSibling ? "sibling-result" : "main-result");
        return { ok: true, content: "Fixture command finished." };
      }
      if (method === "tools.abort") {
        (isSibling ? siblingCancelEntered : cancelEntered).resolve();
        await (isSibling ? siblingCancelDone : cancelDone).promise;
        order.push(isSibling ? "sibling-cancel-cleanup" : "main-cancel-cleanup");
        return { ok: true };
      }
      return undefined;
    });
    const { runtime, internal, respond, events } = setup(host, { ...explorer, tools: ["Bash"] });
    let childRequests = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (++childRequests === 2) return childResponse("Bash");
      childRequested.resolve();
      await childReport.promise;
      return childResponse();
    });
    let requests = 0;
    internal.agent.streamFunction = (...args) => {
      requests++;
      const tasks: AssistantMessage["content"] = [{ type: "toolCall", id: "report-task", name: "Task", arguments: { agent: "explorer", task: "Read and report" } }];
      if (sibling) tasks.push({ type: "toolCall", id: "sibling-task", name: "Task", arguments: { agent: "explorer", task: "Run a slow command" } });
      respond(requests === 1 ? tasks
        : requests === 3 ? [{ type: "toolCall", id: "resumed-main-command", name: "Bash", arguments: { command: "echo current-main" } }]
        : [{ type: "text", text: "Waiting for evidence." }]);
      const stream = internal.agent.streamFunction!(...args);
      internal.agent.streamFunction = driver;
      return stream;
    };
    const driver = internal.agent.streamFunction;
    const run = runtime.prompt("Read and integrate", undefined, "resumed-main-turn");
    let stop: Promise<void> | undefined;
    try {
      await childRequested.promise;
      if (sibling) await siblingEntered.promise;
      await vi.waitFor(() => expect(runtime.getStatus().activity?.phase).toBe("waiting-subagents"));
      childReport.resolve();
      await parentEntered.promise;
      expect([...internal.delegations.values()][0].status).toBe("completed");
      const beforeStop = events.length;
      const terminalEvents = () => events.slice(beforeStop).filter(({ parentToolCallId, event }) => !parentToolCallId && (event.type === "turn_end" || event.type === "agent_end"));
      stop = runtime.abort();
      await cancelEntered.promise;
      if (sibling) await siblingCancelEntered.promise;
      await flush();
      expect(terminalEvents()).toHaveLength(0);
      let settled = false;
      const settlement = runtime.waitForSettlement().then(() => { settled = true; });
      parentResult.resolve();
      await flush();
      expect(settled).toBe(false);
      expect(terminalEvents()).toHaveLength(0);
      cancelDone.resolve();
      if (sibling) {
        await vi.waitFor(() => expect(events.some(({ parentToolCallId, event }) => !parentToolCallId && event.type === "tool_end" && event.toolCallId === "resumed-main-command")).toBe(true));
        expect(terminalEvents()).toHaveLength(0);
        expect(settled).toBe(false);
        siblingResult.resolve(); siblingCancelDone.resolve();
      }
      await Promise.all([run, stop, settlement]);
      expect(terminalEvents().map(({ event }) => event.type)).toEqual(["turn_end", "agent_end"]);
      expect(order.filter((entry) => entry.startsWith("main-"))).toEqual(["main-result", "main-cancel-cleanup"]);
      if (sibling) expect([...internal.delegations.values()][1].status).toBe("aborted");
      expect(requests).toBe(3);
      expect(runtime.getStatus().isRunning).toBe(false);
    } finally {
      childReport.resolve(); parentResult.resolve(); cancelDone.resolve();
      siblingResult.resolve(); siblingCancelDone.resolve();
      await runtime.abort();
      await Promise.all([run, stop]);
      await runtime.dispose();
      fetch.mockRestore();
    }
  });
  it.each(["stop", "next-turn", "dispose", "signal"] as const)("rejects late model authorization after %s without caching or launching", async (kind) => {
    const approval = deferred<RuntimeProviderConfig>();
    const requested = deferred<void>();
    const host = vi.fn(async (method: string): Promise<unknown> => {
      if (method !== "provider.resolveSubagentModel") return undefined;
      requested.resolve();
      return approval.promise;
    });
    const { runtime, internal, task } = setup(host);
    const signal = new AbortController();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => childResponse());
    const pending = task().execute("late-task", { agent: "explorer", task: "Read", model: "fixture/override" }, signal.signal);
    try {
      await requested.promise;
      if (kind === "signal") signal.abort();
      else if (kind === "dispose") await runtime.dispose();
      else await runtime.abort();
      if (kind === "next-turn") await runtime.prompt("A fresh turn", undefined, "new-turn");
      approval.resolve({ ...provider, modelId: "override" });
      const result = await pending;
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringMatching(/cancel|abort|no longer/i) })]));
      expect(fetch).not.toHaveBeenCalled();
      expect(internal.delegations.size).toBe(0);
      expect(internal.subagentOverrideProviders["fixture/override"]).toBeUndefined();
    } finally {
      approval.resolve({ ...provider, modelId: "override" });
      await pending;
      await runtime.dispose();
      fetch.mockRestore();
    }
  });

  it.each(["TaskStop", "dispose"] as const)("%s waits for a real child shell cancellation acknowledgement", async (kind) => {
    const entered = deferred<void>();
    const result = deferred<void>();
    const cancelEntered = deferred<void>();
    const cancelDone = deferred<void>();
    const host = vi.fn(async (method: string): Promise<unknown> => {
      if (method === "tools.execute") {
        entered.resolve();
        await result.promise;
        return { ok: true, content: "partial shell output" };
      }
      if (method === "tools.abort") {
        cancelEntered.resolve();
        await cancelDone.promise;
        return { ok: true };
      }
      return undefined;
    });
    const { runtime, internal, task } = setup(host, { ...explorer, tools: ["Bash"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => childResponse("Bash"));
    let operation: Promise<unknown> | undefined;
    try {
      await task().execute("shell-task", { agent: "explorer", task: "Run the fixture command" }, undefined);
      await entered.promise;
      const record = [...internal.delegations.values()][0];
      const stop = internal.agent.state.tools.find((tool) => tool.name === "TaskStop")!;
      let settled = false;
      operation = (kind === "dispose" ? runtime.dispose() : stop.execute("stop-child", {}, undefined)).then(() => { settled = true; });
      await cancelEntered.promise;
      result.resolve();
      await flush();
      expect(settled).toBe(false);
      expect(record.status).toBe("running");
      cancelDone.resolve();
      await operation;
      expect(record.status).toBe(kind === "dispose" ? "aborted" : "stopped");
      expect(host.mock.calls.filter(([method]) => method === "tools.abort")).toHaveLength(1);
    } finally {
      result.resolve(); cancelDone.resolve();
      await operation;
      await runtime.dispose();
      fetch.mockRestore();
    }
  });

  it("does not reopen a stopped run when its prompt preflight resolves late", async () => {
    const entered = deferred<void>();
    const ready = deferred<void>();
    const host = vi.fn(async (method: string): Promise<unknown> => {
      if (method === "memory.settings.get") { entered.resolve(); await ready.promise; }
      return undefined;
    });
    const { runtime, internal } = setup(host);
    const stream = vi.spyOn(internal.agent, "prompt");
    const run = runtime.prompt("Delayed prompt");
    const rejected = expect(run).rejects.toMatchObject({ errorCode: "TURN_ABORTED" });
    try {
      await entered.promise;
      await runtime.abort();
      ready.resolve();
      await rejected;
      expect(stream).not.toHaveBeenCalled();
    } finally { ready.resolve(); await rejected; await runtime.dispose(); }
  });
  it("rejects an already-cancelled resume without constructing a new child", async () => {
    const { runtime, internal, task } = setup();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => childResponse());
    try {
      await task().execute("first-task", { agent: "explorer", task: "Read before resuming" }, undefined);
      const record = [...internal.delegations.values()][0];
      await record.completion;
      const signal = new AbortController();
      signal.abort();
      const result = await task().execute("cancelled-resume", { agent: "explorer", task: "Continue", resume: record.delegationId }, signal.signal);
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringMatching(/cancel/i) })]));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(internal.delegations.size).toBe(1);
      expect(record.status).toBe("completed");
    } finally { await runtime.dispose(); fetch.mockRestore(); }
  });
  it("preserves the original child tool failure and completed status without Stop", async () => {
    const failure = new Error("original host failure");
    const host = vi.fn(async (method: string): Promise<unknown> => {
      if (method === "tools.execute") throw failure;
      return undefined;
    });
    const { runtime, internal, task, events } = setup(host);
    let requests = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => childResponse(++requests === 1));
    try {
      await task().execute("error-task", { agent: "explorer", task: "Read" }, undefined);
      const record = [...internal.delegations.values()][0];
      await record.completion;
      expect(record.status).toBe("completed");
      expect(requests).toBe(2);
      const failedTool = events.find(({ event }) => event.type === "tool_end");
      expect(JSON.stringify(failedTool)).toContain("original host failure");
    } finally { await runtime.dispose(); fetch.mockRestore(); }
  });
});
