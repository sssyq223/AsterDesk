import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentRun, type SubagentRunResult } from "./subagent.js";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AskToolRequest, AgentEventEnvelope, SubagentDefinition, UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, type DelegationRecord, type RuntimeProviderConfig } from "./runtime.js";
import type { DelegationChainRegistry } from "./delegation-chain.js";

const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", modelId: "parent", apiKey: "", authKind: "none",
  baseUrl: "https://fixture.invalid/v1", apiStyle: "openai-chat",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const explorer: SubagentDefinition = {
  name: "explorer", description: "Report findings", tools: ["Read"], prompt: "Report findings", source: "builtin",
  model: { providerId: "fixture", modelId: "child" },
};
function receipt(messages: AgentMessage[]): string {
  for (const message of messages) {
    if (message.role !== "toolResult" || message.toolName !== "Task") continue;
    const detail = message.details;
    if (detail && typeof detail === "object" && "delegationId" in detail && typeof detail.delegationId === "string") return detail.delegationId;
  }
  throw new Error("No Task handle in parent context");
}
function setup() {
  const diagnosticResults: unknown[] = [];
  const realRun = SubagentRun.prototype.run;
  vi.spyOn(SubagentRun.prototype, "run").mockImplementation(async function (this: SubagentRun): Promise<SubagentRunResult> {
    const result = await realRun.call(this);
    const diagnostic = { ...result, reportKind: "diagnostic" };
    diagnosticResults.push(diagnostic);
    return diagnostic;
  });
  const events: AgentEventEnvelope[] = [];
  const questions: AskToolRequest[] = [];
  let onQuestion: (request: AskToolRequest) => void = () => {};
  const host = { call: vi.fn(async (_method: string, _params: unknown): Promise<unknown> => undefined), onNotification: () => () => {} };
  const runtime = new DesktopAgentRuntime({
    host: host as never,
    sessionId: "retry-fixture", mode: "agent", provider, thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: [explorer], subagentProviders: { "fixture/child": { ...provider, modelId: "child" } },
    onEvent: envelope => {
      events.push(envelope);
      if (envelope.event.type === "asktool_request") {
        questions.push(envelope.event.request); onQuestion(envelope.event.request);
      }
    },
  });
  const internal = runtime as unknown as { agent: Agent; delegations: Map<string, DelegationRecord>; delegationChains: DelegationChainRegistry; transcriptHistory: UiMessage[] };
  let step = 0;
  internal.agent.streamFunction = (_model, context) => {
    const current = step++;
    const content: AssistantMessage["content"] = current < 7
      ? [{ type: "toolCall", id: "parent-call-" + current, name: current % 2 ? "TaskWait" : "Task",
        arguments: current % 2 ? {} : { agent: "explorer", task: "Inspect", ...(current ? { resume: receipt(context.messages) } : {}) } }]
      : [{ type: "text", text: "Stopped retrying." }];
    const message: AssistantMessage = {
      role: "assistant", api: "openai-completions", provider: "fixture", model: "parent",
      content, stopReason: current < 7 ? "toolUse" : "stop", timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "done", reason: current < 7 ? "toolUse" : "stop", message }); stream.end(); });
    return stream;
  };
  const fetch = vi.fn(async () => new Response([
    { delta: { role: "assistant", content: "" }, finish_reason: null },
    { delta: {}, finish_reason: "stop" },
  ].map(choice => "data: " + JSON.stringify({ id: "child", model: "child", choices: [{ index: 0, ...choice }] }) + "\n\n").join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetch);
  return { runtime, internal, events, questions, fetch, host, diagnosticResults,
    nextQuestion: () => new Promise<AskToolRequest>(resolve => { onQuestion = resolve; }),
    retryOnNextPrompt: () => { step = 6; },
  };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("repeated delegation failure user path with live settlement", () => {
  it("invalidates approval on a mode round trip while canonical history is loading", async () => {
    const s = setup();
    let release!: (value: unknown) => void;
    let entered!: () => void;
    const loading = new Promise<void>(resolve => { entered = resolve; });
    let run: Promise<unknown> | undefined;
    try {
      const asked = s.nextQuestion();
      run = s.runtime.prompt("Inspect and retry.");
      const request = await asked;
      const row = s.internal.transcriptHistory.find(message => Boolean(message.parentToolCallId))!;
      const canonical = { ...row };
      row.displayTruncated = true;
      s.host.call.mockImplementation(async method => {
        if (method !== "session.getMessage") return undefined;
        entered();
        return new Promise(resolve => { release = resolve; });
      });
      s.runtime.resolveAskTool({ sessionId: "retry-fixture", requestId: request.requestId, answers: [["Retry just this once"]] });
      await loading;
      s.runtime.setMode("plan"); s.runtime.setMode("agent");
      release({ message: canonical });
      await run;
      expect(s.fetch).toHaveBeenCalledTimes(3);
    } finally { release?.(undefined); await s.runtime.abort(); await run; await s.runtime.dispose(); }
  });
  it.each(["approve", "skip", "expire", "cancel", "stop", "dispose", "mode", "snapshot"])("fails three live children, then %s", async action => {
    const s = setup();
    let run: Promise<unknown> | undefined;
    try {
      if (action === "expire") vi.useFakeTimers();
      const asked = s.nextQuestion();
      run = s.runtime.prompt("Inspect with the explorer and retry the same chain.");
      const request = await asked;
      expect(s.fetch).toHaveBeenCalledTimes(3);
      expect(s.questions).toHaveLength(1);
      expect(request.questions[0].question).toContain("SUBAGENT_NO_REPORT");
      const first = [...s.internal.delegations.values()][0].delegationId;
      expect(s.internal.delegationChains.lookup(first)?.failureStreak?.count).toBe(3);
      expect(s.diagnosticResults[0]).toHaveProperty("reportKind", "diagnostic");
      const task = s.internal.agent.state.tools.find(tool => tool.name === "Task")!;
      const duplicate = await task.execute("duplicate", { agent: "explorer", task: "Inspect", resume: first });
      expect(duplicate.details).not.toHaveProperty("delegationId");
      expect(s.questions).toHaveLength(1);
      if (action === "expire") {
        await vi.advanceTimersByTimeAsync(300_000);
      } else if (action === "cancel") await s.runtime.abort();
      else if (action === "stop") s.runtime.requestGracefulStop();
      else if (action === "dispose") await s.runtime.dispose();
      else if (action === "mode") { s.runtime.setMode("plan"); s.runtime.setMode("agent"); }
      else {
        if (action === "snapshot") s.internal.delegationChains.noteReads(s.internal.delegationChains.lookup(first)!.delegateSessionId, ["changed.ts"], 1);
        s.runtime.resolveAskTool({ sessionId: "retry-fixture", requestId: request.requestId,
          answers: action === "skip" ? [null] : [["Retry just this once"]] });
      }
      await run;
      expect(s.fetch).toHaveBeenCalledTimes(action === "approve" ? 4 : 3);
      expect(() => s.runtime.resolveAskTool({ sessionId: "retry-fixture", requestId: request.requestId,
        answers: [["Retry just this once"]] })).toThrow("no longer pending");
      if (action === "skip") {
        s.retryOnNextPrompt();
        await s.runtime.prompt("Automatic continuation", undefined, undefined, false);
        expect(s.questions).toHaveLength(1);
        expect(s.fetch).toHaveBeenCalledTimes(3);
        // A genuine new user prompt can ask anew, but never inherits old approval.
        s.retryOnNextPrompt(); const next = s.nextQuestion();
        run = s.runtime.prompt("Please consider the same delegation again.");
        const again = await next;
        expect(s.questions).toHaveLength(2);
        expect(s.fetch).toHaveBeenCalledTimes(3);
        s.runtime.resolveAskTool({ sessionId: "retry-fixture", requestId: again.requestId, answers: [["Retry just this once"]] });
        await run; expect(s.fetch).toHaveBeenCalledTimes(4);
      }
    } finally { await s.runtime.abort(); await run; await s.runtime.dispose(); }
  });
});
