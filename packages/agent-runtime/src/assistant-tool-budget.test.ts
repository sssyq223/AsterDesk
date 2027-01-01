import { createRequire } from "node:module";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { AssistantToolBudget } from "./assistant-tool-budget.js";

const sessionTask = "plugin_pi_session_orchestrator_SessionTask";
const tool = (name: string, execute: AgentTool["execute"]): AgentTool => ({
  name, label: name, description: name, parameters: Type.Object({}), execute,
});
const output = (text = "ok", details: unknown = undefined) => ({
  content: [{ type: "text" as const, text }], details,
});
const large = "x".repeat(65_536);

// Use the installed tool's action handlers, runtime and reference store. Only
// the desktop gateway and private plugin settings use synthetic data.
const plugin = createRequire(new URL("../../../plugins/session-orchestrator-local/main.js", import.meta.url));
const { createActions }: {
  createActions(runtime: unknown): { execute(args: unknown, ctx: { sessionId: string }): Promise<unknown> };
} = plugin("./actions.js");
const { createReferenceStore }: {
  createReferenceStore(api: unknown): Promise<unknown>;
} = plugin("./state.js");
const { createRuntime }: {
  createRuntime(store: unknown, api: unknown): { dispose(): void };
} = plugin("./runtime.js");

const pause = { state: "paused", evidenceMessageId: "stop", recordedBySessionId: "owner",
  recordedAt: "2026-12-14T11:00:00Z", note: "Waiting for a second review" };
const receipt = { id: "m", sourceSessionId: "owner", targetSessionId: "w", kind: "task",
  pluginId: "pi.session-orchestrator", status: "completed", turnId: "t", updatedAt: "2026-12-14T10:00:00Z" };

async function coordinator(report: string, status = "completed") {
  const source = { ...receipt, content: "TASK_ORIGINAL", status,
    ...(status === "failed" ? { error: "Reviewer unavailable" } : { result: report, taskOutcome: pause }) };
  const store = await createReferenceStore({ getSettings: async () => ({}), setSettings: async () => {} });
  const runtime = createRuntime(store, { desktop: {
    listOperations: () => ["result", "status", "list", "recordPause"].map(action =>
      ({ id: "session/collaboration/" + action })),
    invoke: ({ operation, args: [{ sessionId }] }: { operation: string; args: [{ sessionId: string }] }) => {
      switch (operation) {
        case "session/collaboration/status":
          return {
            sessionId, status, observedAt: "2026-12-14T12:00:00Z",
            currentTask: { messageId: "m", turnId: "t", senderSession: { sessionId: "owner" }, text: source.content },
            result: { messageId: "m", turnId: "t", status, text: report, taskOutcome: pause },
            recentExchanges: [{ preview: "EXCHANGE_ORIGINAL" }], createdSessions: [{ sessionId: "CHILD" }],
          };
        case "session/collaboration/list":
          return { sessions: Array.from({ length: 100 }, (_, i) => ({
            sessionId: "s" + i, status: "idle", title: i ? "Task " + i : "🔎".repeat(8192), updatedAt: receipt.updatedAt,
            createdSessions: [{ sessionId: "CHILD" }],
          })) };
        case "session/collaboration/result":
          return { ready: true, message: { ...source, targetSessionId: sessionId } };
        case "session/collaboration/recordPause":
          return { message: source };
        default: throw Error("Unexpected operation");
      }
    },
  } });
  const handler = createActions(runtime);
  const raw = tool(sessionTask, async (_id, args) => {
    const details = await handler.execute(args, { sessionId: "owner" });
    return output(JSON.stringify(details, null, 2), details);
  });
  const wrapped = new AssistantToolBudget().wrap(raw);
  const request = async (args: Record<string, unknown>) => {
    const result = await wrapped.execute(String(args.action), args);
    const [block] = result.content;
    expect(result.content).toHaveLength(1);
    expect(block?.type === "text" && JSON.parse(block.text)).toEqual(result.details);
    return result.details;
  };
  return { request, raw, dispose: runtime.dispose };
}

describe("assistant SessionTask exchanges", () => {
  it("keeps the selected receipt and its pause evidence without echoing reports in discovery or mutations", async () => {
    const { request, raw, dispose } = await coordinator("REPORT_ORIGINAL");
    try {
      const selector = { sessionId: "w", messageId: "m" };
      const ordinary = await raw.execute("worker", { action: "result", ...selector });
      expect(ordinary.details).toMatchObject({ message: { content: "TASK_ORIGINAL" }, worker: { report: "REPORT_ORIGINAL" } });
      const list = await request({ action: "list" });
      expect(list).toMatchObject({ action: "list", hasMore: true });
      expect(list).toHaveProperty("sessions.length", 10);
      expect(list).toHaveProperty("sessions.0.sessionId", "s0");
      expect(list).toHaveProperty("sessions.0.title", "🔎".repeat(160));
      expect(list).toHaveProperty("sessions.0.titleTruncated", true);
      expect(list).not.toHaveProperty("workers");
      const acceptance = await request({ action: "accept", ...selector, note: "Checked the receipt" });
      expect(acceptance).toMatchObject({ accepted: true, acceptances: [
        { ...selector, acceptedBySessionId: "owner", note: "Checked the receipt", acceptedAt: expect.any(String) },
      ], workers: [{ ...selector, turnId: "t", status: "completed", acceptanceStatus: "accepted" }] });
      const summary = await request({ action: "status", sessionIds: ["w"] });
      expect(summary).toMatchObject({ workers: [{ sessionId: "w", status: "completed", observedAt: "2026-12-14T12:00:00Z",
        currentTask: { messageId: "m", senderSession: { sessionId: "owner" } }, result: { messageId: "m", taskOutcome: pause },
        acceptance: { ...selector, acceptedBySessionId: "owner" },
      }] });
      const paused = await request({ action: "recordPause", ...selector, evidenceMessageId: "stop", note: pause.note });
      expect(paused).toMatchObject({ sessionId: "w", message: { ...receipt, taskOutcome: pause } });
      expect(JSON.stringify([list, acceptance, summary, paused])).not.toMatch(/ORIGINAL|CHILD/);
      expect(ordinary.details).toMatchObject({ message: { content: "TASK_ORIGINAL", result: "REPORT_ORIGINAL" } });
    } finally { dispose(); }
  });

  it.each(["result", "wait"])("returns one complete small finding on a specific %s", async action => {
    const { request, dispose } = await coordinator("Review blocked on a missing test.");
    try {
      const value = await request({ action, sessionId: "w", messageId: "m" });
      const projection = { ready: true, message: { ...receipt, result: "Review blocked on a missing test.", taskOutcome: pause } };
      expect(value).toMatchObject(action === "result" ? projection : { timedOut: false, results: [projection] });
      expect(JSON.stringify(value).match(/Review blocked/g)).toHaveLength(1);
      expect(JSON.stringify(value)).not.toContain("TASK_ORIGINAL");
    } finally { dispose(); }
  });

  it("bounds a long report with head and tail excerpts without charging for removed copies", async () => {
    const { request, dispose } = await coordinator("All done " + "大".repeat(2000) + " except a new blocker.");
    try {
      const value = await request({ action: "result", sessionId: "w", messageId: "m" });
      expect(value).toMatchObject({ ready: true, message: { ...receipt, taskOutcome: pause, partial: true, reportTruncated: true } });
      const truncatedResult = (value as { message: { result: string } }).message.result;
      expect(Buffer.byteLength(truncatedResult)).toBeLessThanOrEqual(4096);
      expect(truncatedResult).toContain("All done");
      expect(truncatedResult).toContain("except a new blocker.");
      const batch = await request({ action: "wait", sessionIds: ["w", "x"] });
      expect(batch).toMatchObject({ timedOut: false, results: [
        { message: { id: "m", targetSessionId: "w", taskOutcome: pause } },
        { message: { id: "m", targetSessionId: "x", taskOutcome: pause } },
      ] });
      expect(JSON.stringify(batch)).not.toMatch(/All done|ORIGINAL/);
      await expect(request({ action: "accept", sessionId: "w", messageId: "m" })).resolves.toMatchObject({ accepted: true });
    } finally { dispose(); }
  });

  it("retains the full 4 KiB boundary including multibyte characters", async () => {
    const report = "🧭".repeat(1024);
    const { request, dispose } = await coordinator(report);
    try {
      await expect(request({ action: "result", sessionId: "w", messageId: "m" }))
        .resolves.toMatchObject({ message: { result: report } });
    } finally { dispose(); }
  });

  it("keeps failed deliveries distinct from failed reads and rejected writes", async () => {
    const { request, dispose } = await coordinator("", "failed");
    try {
      const selector = { sessionId: "w", messageId: "m" };
      await expect(request({ action: "result", ...selector })).resolves.toMatchObject({
        ready: true, message: { id: "m", status: "failed", error: "Reviewer unavailable", turnId: "t" },
      });
      await expect(request({ action: "result", ...selector, messageId: "other" }))
        .rejects.toThrow("different session delivery");
      await expect(request({ action: "accept", ...selector })).rejects.toThrow("Only a completed host delivery");
    } finally { dispose(); }
  });

  it("retains retry and deadline evidence on timeout and avoids projecting a failed plugin action", async () => {
    const activity = { state: "retrying", messageId: "m", turnId: "t" };
    const timeout = { action: "wait", timedOut: true,
      workers: [{ sessionId: "w", status: "running", activity, recentExchanges: [{ preview: "EXCHANGE_ORIGINAL" }] }] };
    const budget = new AssistantToolBudget();
    const wait = budget.wrap(tool(sessionTask, async () => output(JSON.stringify(timeout), timeout)));
    const result = await wait.execute("wait", { action: "wait", sessionIds: ["w"] });
    expect(result.details).toEqual({ action: "wait", timedOut: true,
      workers: [{ sessionId: "w", status: "running", activity }] });
    expect(JSON.stringify(result)).not.toContain("EXCHANGE_ORIGINAL");
    const failure = { ...output("FAILURE", { action: "list", sessions: [] }), isError: true };
    const list = budget.wrap(tool(sessionTask, async () => failure));
    await expect(list.execute("failed", { action: "list" })).resolves.toBe(failure);
  });
});

describe("personal assistant tool allowance", () => {
  it("shares one allowance across tools and follow-ups, then gives the next user turn a fresh allowance", async () => {
    const budget = new AssistantToolBudget();
    const read = budget.wrap(tool("Read", async () => output("a".repeat(40_000))));
    const run = vi.fn(async () => output());
    await read.execute("read", {});
    const search = budget.wrap(tool("memory_search", run));
    const input = { query: "汉".repeat(6_000) };
    await expect(search.execute("query", input)).rejects.toThrow(/"executed":false/);
    expect(run).not.toHaveBeenCalled();
    budget.clear();
    await expect(search.execute("new", input)).resolves.toEqual(output());
  });

  it("protects one write after repeated optional reads and keeps the exact receipt", async () => {
    const budget = new AssistantToolBudget();
    const lookup = budget.wrap(tool("AssistantStatus", async () => output()));
    for (let i = 0; i < 31; i++) await lookup.execute(String(i), {});
    await expect(lookup.execute("last", {})).rejects.toThrow("assistant_tool_budget");
    const receipt = output("created", { id: "task", revision: 7 });
    const write = budget.wrap(tool("AssistantProposeTask", async () => receipt));
    await expect(write.execute("propose", {})).resolves.toBe(receipt);
    await expect(write.execute("again", {})).rejects.toThrow(/"executed":false/);
  });

  it("charges an oversized input already emitted by the model even if it cannot be dispatched", async () => {
    const budget = new AssistantToolBudget();
    const run = vi.fn(async () => output());
    const read = budget.wrap(tool("memory_search", run));
    await expect(read.execute("large", { query: large })).rejects.toThrow(/"executed":false/);
    await expect(read.execute("small", {})).rejects.toThrow(/"executed":false/);
    expect(run).not.toHaveBeenCalled();
  });

  it("settles concurrent observations once without consuming the write allowance", async () => {
    const budget = new AssistantToolBudget();
    let resolve!: (result: ReturnType<typeof output>) => void;
    const pending = new Promise<ReturnType<typeof output>>((done) => { resolve = done; });
    const read = budget.wrap(tool("Read", async () => pending));
    const requests = [read.execute("a", {}), read.execute("b", {})];
    const record = output("a".repeat(54_000));
    resolve(record);
    const results = await Promise.all(requests);
    expect(results.filter((result) => result === record)).toHaveLength(1);
    expect(results.find((result) => result !== record)?.details).toMatchObject({ executed: true, partial: true });
    const write = budget.wrap(tool("AssistantReminder", async () => output()));
    await expect(write.execute("c", { action: "create", text: "a".repeat(3_500) })).resolves.toEqual(output());
  });

  it.each([
    ["AssistantStatus", {}], ["AssistantReminder", { action: "clock" }],
    [sessionTask, { action: "result" }], ["memory_recall", {}], ["Read", {}],
  ] as const)("omits a whole oversized %s observation including its details", async (name, args) => {
    const budget = new AssistantToolBudget();
    const read = budget.wrap(tool(name, async () => output("completed" + large, { blocker: "review failed" })));
    const result = await read.execute("read", args);
    const text = JSON.stringify(result);
    expect(text).toContain("partial");
    expect(text).toContain("assistant_tool_budget");
    expect(text).not.toContain("completed");
    expect(text).not.toContain("review failed");
  });

  it.each([
    ["AssistantReminder", "create"], [sessionTask, "supervise"], [sessionTask, "accept"],
    [sessionTask, "recordPause"], ["memory_update", ""], ["memory_forget", ""],
  ])("never loses a dispatched %s %s receipt, even when oversized", async (name, action) => {
    const budget = new AssistantToolBudget();
    const receipt = output(large, { revision: 2 });
    const execute = vi.fn(async () => receipt);
    const write = budget.wrap(tool(name, execute));
    await expect(write.execute("first", { action })).resolves.toBe(receipt);
    await expect(write.execute("second", { action })).rejects.toThrow(/"executed":false/);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("reserves receipt bytes synchronously and isolates late settlement after a reset", async () => {
    const budget = new AssistantToolBudget();
    let settle!: (result: ReturnType<typeof output>) => void;
    const pending = new Promise<ReturnType<typeof output>>((resolve) => { settle = resolve; });
    const execute = vi.fn(async () => pending);
    const write = budget.wrap(tool("memory_save", execute));
    const first = write.execute("first", { text: "a".repeat(58_000) });
    await expect(write.execute("second", {})).rejects.toThrow(/"executed":false/);
    expect(execute).toHaveBeenCalledTimes(1);
    budget.clear();
    const receipt = output(large);
    settle(receipt);
    await expect(first).resolves.toBe(receipt);
    await expect(write.execute("next", {})).resolves.toBe(receipt);
  });

  it("keeps cancellation and thrown errors unchanged", async () => {
    const budget = new AssistantToolBudget();
    const denied = new Error("PERMISSION_DENIED");
    const execute = vi.fn(async () => { throw denied; });
    const read = budget.wrap(tool("Read", execute));
    await expect(read.execute("read", {})).rejects.toBe(denied);
    const cancellation = new Error("cancelled");
    await expect(read.execute("cancel", { path: large }, AbortSignal.abort(cancellation))).rejects.toBe(cancellation);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([{ isError: true }, { details: { errorCode: "PERMISSION_DENIED" } },
    { details: { error: "cancelled" } }, { details: { ok: false } }])("keeps explicit failures intact", async (flags) => {
    const budget = new AssistantToolBudget();
    const failure = { ...output(large), ...flags };
    const read = budget.wrap(tool("Read", async () => failure));
    await expect(read.execute("read", {})).resolves.toBe(failure);
    await expect(read.execute("again", {})).rejects.toThrow("assistant_tool_budget");
  });

  it("does not wrap independent history, interaction or non-assistant tools", () => {
    const budget = new AssistantToolBudget();
    for (const name of ["AssistantHistory", "asktool", "Bash"]) {
      const original = tool(name, async () => output());
      expect(budget.wrap(original)).toBe(original);
    }
  });
});
