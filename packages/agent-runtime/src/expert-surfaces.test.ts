import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { AgentEventEnvelope, ExpertBeforeTurnFinishContext, PlanExecution } from "@asterdesk/shared";
import { usageToPi } from "./agent-messages.js";
import { DesktopAgentRuntime } from "./runtime.js";
import { clearTrustedExtensionCache } from "./extensions/runner.js";
import type { SessionExpertPrompt } from "./session-expert.js";

const runtimes: DesktopAgentRuntime[] = [];
const extensionRoots: string[] = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.dispose(); for (const root of extensionRoots.splice(0)) rmSync(root, { recursive: true, force: true }); clearTrustedExtensionCache(); vi.restoreAllMocks(); });
const accept = { action: "accept" };
const revise = { action: "revise", message: "Private expert feedback: add verification" };
const confirmation = { title: "Review", summary: "Review before committing", actions: [{ id: "continue", label: "Continue", allowNote: true }] };
const reply = { confirmationId: "durable-confirmation", actionId: "continue", note: "Private confirmation note" };
const execution: PlanExecution = { id: "execution", proposalId: "goal", sessionId: "session", kind: "goal",
  title: "Verified goal", plan: "# Goal\n## Acceptance criteria\n- build\n", question: "Approve?",
  artifact: { relativePath: ".pi/goal/goal.md", sha256: "original-hash", sizeBytes: 42 }, targetPermissionMode: "auto", state: "running" };
const planProposal = { title: "Safe plan", markdown: "# Steps\nRun checks", question: "Proceed?" };
const goalProposal = { summary: "Implemented and verified", criteria: [{ id: "build", status: "met", evidence: "test.log: passed" }] };
type Surface = "planDraft" | "goalStage";

function fixture(surface: Surface, steps: (string | AssistantMessage["content"])[], decisions: (() => unknown)[], enabled = true, goalDraft = false, extensionCallbacks = false) {
  const events: AgentEventEnvelope[] = [], requests: Context[] = [], checks: ExpertBeforeTurnFinishContext[] = [];
  const expert: SessionExpertPrompt = { binding: { pluginId: "demo", expertId: "review", boundVersion: "v1" },
    invocationId: "opaque-main", prompt: "Review proposals", checks: [{ id: "verify", appliesTo: [surface] }] };
  const call = vi.fn(async (method: string, params?: unknown) => {
    if (method === "experts.beforeTurnFinish") checks.push((params as { context: ExpertBeforeTurnFinishContext }).context);
    if (method === "experts.beforeTurnFinish" || method === "experts.confirmations.request") return decisions.shift()?.();
    if (method === "plans.goalProgress") return { allowContinuation: false };
    if (method === "plans.submit") return { status: "pending", proposal: { id: "proposal", ...planProposal,
      artifact: { relativePath: ".pi/plan/proposal.md", sha256: "host-hash", sizeBytes: 42 } } };
    return {};
  });
  const extensionRoot = extensionCallbacks
    ? mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-callbacks-")) : undefined;
  const callbackLog = extensionRoot ? join(extensionRoot, "callbacks.jsonl") : undefined;
  const extensionEntry = extensionRoot ? join(extensionRoot, "callbacks.mjs") : undefined;
  if (extensionRoot) extensionRoots.push(extensionRoot);
  if (extensionEntry) writeFileSync(extensionEntry, `
    import { appendFileSync } from "node:fs";
    export default pi => {
      for (const type of ["message_start", "message_end"]) pi.on(type, event => {
        if (event.message.role !== "assistant") return;
        appendFileSync(${JSON.stringify(callbackLog)}, JSON.stringify({ type, text: event.message.content
          .filter(part => part.type === "text").map(part => part.text).join("") }) + "\\n");
      });
    };
  `);
  const runtime = new DesktopAgentRuntime({ sessionId: "session", mode: surface === "goalStage" || goalDraft ? "goal" : "plan", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", modelId: "parent", baseUrl: "https://fixture.invalid/v1",
      apiKey: "fixture", supportsReasoning: true, supportedThinkingLevels: ["off", "low"], apiStyle: "openai-chat" },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T,>(method: string, params?: unknown) => await call(method, params) as T },
    trustedExtensions: extensionEntry && extensionRoot ? [{ id: extensionEntry, entry: extensionEntry, root: extensionRoot, label: "Callback observer", source: "plugin" }] : undefined,
    onEvent: envelope => events.push(envelope), sessionExpert: enabled ? expert : undefined });
  runtimes.push(runtime);
  vi.spyOn(runtime["models"], "streamSimple").mockImplementation((model, context) => {
    requests.push(structuredClone(context));
    const next = steps.shift() ?? "Finished.";
    const content: AssistantMessage["content"] = typeof next === "string" ? [{ type: "text", text: next }] : next;
    const reason = content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
    const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content, timestamp: 1, usage: usageToPi({ inputTokens: 2, outputTokens: 3, totalTokens: 5 }), stopReason: reason };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason, message }); stream.end(); return stream;
  });
  const run = async () => { if (extensionEntry) await runtime.loadTrustedExtensions(); return surface === "goalStage" ? runtime.executeApprovedPlan(execution, "durable-turn") : runtime.prompt("Prepare proposal", "user", "durable-turn"); };
  const history = () => JSON.stringify([events, runtime["fullEntries"], runtime["agent"].state.messages]);
  const audit = () => events.some(({ event }) => event.type === "tool_end" && event.result !== undefined && JSON.stringify(event.result).includes('"goalCompletion":true'));
  const extensionEvents = (): Array<{ type: string; text: string }> => callbackLog
    ? readFileSync(callbackLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { runtime, run, checks, events, requests, call, history, audit, extensionEvents };
}
function proposal(surface: Surface, id = "proposal", goalDraft = false): AssistantMessage["content"] {
  return [{ type: "toolCall", id, name: surface === "goalStage" ? "CompleteGoal" : goalDraft ? "SubmitGoal" : "SubmitPlan",
    arguments: surface === "goalStage" ? goalProposal : planProposal }];
}
function deferred() { let resolve!: (value: unknown) => void; const promise = new Promise<unknown>(done => { resolve = done; }); return { promise, resolve }; }

describe.each(["planDraft", "goalStage"] as const)("expert %s commit gate", surface => {
  it("revises privately and confirms in the same durable turn before the original commit", async () => {
    const f = fixture(surface, [proposal(surface), proposal(surface, "revised"), "Final report."],
      [() => revise, () => ({ action: "requestConfirmation", confirmation }), () => reply, () => accept]);
    await f.run();
    expect(f.checks).toHaveLength(3);
    expect(f.checks.every(check => check.surface === surface && check.turnId === "durable-turn")).toBe(true);
    expect(f.checks[2]).toMatchObject({ confirmationReply: reply, candidate: f.checks[1].candidate });
    expect(JSON.stringify(f.requests[1])).toContain(revise.message);
    expect(f.history()).not.toMatch(/Private expert feedback|Private confirmation note|opaque-main/);
    expect(f.events.filter(({ event }) => event.type === "agent_start")).toHaveLength(1);
    if (surface === "planDraft") {
      expect(f.call.mock.calls.filter(([method]) => method === "plans.submit")).toHaveLength(1);
      expect(f.call).toHaveBeenCalledWith("plans.submit", { sessionId: "session", turnId: "durable-turn", toolCallId: "revised", kind: "plan", ...planProposal });
      expect(f.runtime.getStatus().planningState).toBe("awaiting_approval");
      expect(f.history()).toContain("host-hash");
    } else {
      expect(f.history()).toContain('"goalCompletion":true');
      expect(f.history()).toContain("test.log: passed");
      expect(JSON.parse(f.checks[0].candidate.assistantText)).toMatchObject({ executionId: "execution", ...goalProposal });
    }
  });

  it.each([() => ({ action: "blocked", reason: "Not ready" }), () => ({ action: "revise", message: "" }), () => { throw new Error("Private diagnostics"); }])(
    "prevents commit on blocked or failed required checks", async decision => {
      const f = fixture(surface, [proposal(surface), "Stopped."], [decision]); await f.run();
      expect(f.checks).toHaveLength(1);
      expect(f.call.mock.calls.some(([method]) => method === "plans.submit")).toBe(false);
      expect(f.history()).not.toContain('"goalCompletion":true');
      expect(f.history()).not.toContain("Private diagnostics");
    });

  it("does not commit a late accepted check after cancellation", async () => {
    const entered = deferred(), pending = deferred();
    const f = fixture(surface, [proposal(surface)], [() => { entered.resolve(true); return pending.promise; }]);
    const run = f.run(); await entered.promise; const aborted = f.runtime.abort(); pending.resolve(accept); await aborted; await run;
    expect(f.call.mock.calls.some(([method]) => method === "plans.submit")).toBe(false);
    expect(f.history()).not.toContain('"goalCompletion":true');
  });

  it("retains the unchanged no-expert commit path", async () => {
    const f = fixture(surface, [proposal(surface), "Final report."], [], false); await f.run();
    expect(f.checks).toHaveLength(0);
    if (surface === "planDraft") expect(f.call.mock.calls.some(([method]) => method === "plans.submit")).toBe(true);
    else expect(f.history()).toContain('"goalCompletion":true');
  });
});

it("also gates SubmitGoal contracts on planDraft, without enabling delivery in Goal mode", async () => {
  const f = fixture("planDraft", [proposal("planDraft", "goal-draft", true)], [() => accept], true, true);
  await f.run(); expect(f.checks.map(check => check.surface)).toEqual(["planDraft"]);
  expect(f.call).toHaveBeenCalledWith("plans.submit", expect.objectContaining({ kind: "goal", toolCallId: "goal-draft" }));
});

for (const scenario of ["plan negotiation", "goal negotiation", "approved goal execution"] as const) {
  it(`${scenario}: invokes each assistant extension callback exactly once`, async () => {
    const surface = scenario === "approved goal execution" ? "goalStage" : "planDraft";
    const goalDraft = scenario === "goal negotiation";
    const f = fixture(surface, [proposal(surface, "proposal", goalDraft), "Final report."], [() => accept], true, goalDraft, true);
    await f.run();
    const callbacks = f.extensionEvents();
    expect(callbacks.filter(event => event.type === "message_start")).toHaveLength(f.requests.length);
    expect(callbacks.filter(event => event.type === "message_end").map(event => event.text)).toEqual(f.requests.map((_, index) => index === 0 ? "" : "Final report."));
    expect(f.checks).toHaveLength(1);
    if (surface === "planDraft") expect(f.call.mock.calls.some(([method]) => method === "plans.submit")).toBe(true);
    else expect(f.audit()).toBe(true);
  });
}

for (const surface of ["planDraft", "goalStage"] as const) {
  it(`${surface}: changing mode while proposal review waits prevents commit`, async () => {
    const entered = deferred(), pending = deferred();
    const f = fixture(surface, [proposal(surface), "Stopped."], [() => { entered.resolve(true); return pending.promise; }]);
    const run = f.run();
    try {
      await entered.promise;
      f.runtime.setMode(surface === "planDraft" ? "goal" : "plan");
      pending.resolve(accept); await run;
      expect(f.checks).toHaveLength(1);
      expect(f.call.mock.calls.some(([method]) => method === "plans.submit")).toBe(false);
      expect(f.history()).not.toContain('"goalCompletion":true');
    } finally { pending.resolve(accept); await run; }
  });
}
