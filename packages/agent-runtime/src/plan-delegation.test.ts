import { getCurrentTools, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { SubagentDefinition } from "@asterdesk/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import * as binding from "./subagent-model-binding.js";
import { isPlanResearchTool, planResearchDefinition } from "./plan-delegation.js";
import { CONTEXT_COMPACTION_TOOL_NAME } from "./context-compaction-policy.js";

type RuntimeView = {
  agent: Agent;
  buildSubagentTool(): AgentTool;
  scopeDelegateTools(tools: AgentTool[], definition: SubagentDefinition, researchOnly?: boolean): AgentTool[];
};
const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", baseUrl: "http://unused.invalid/v1", modelId: "fixture-model",
  apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const definition: SubagentDefinition = {
  name: "researcher", description: "Inspect the code", tools: ["Read", "Bash", "Write"],
  permission: "auto", prompt: "Inspect and report.", source: "builtin",
};
function setup(options: Partial<ConstructorParameters<typeof DesktopAgentRuntime>[0]> = {}) {
  const host = { call: vi.fn(async (method: string, _params?: unknown) =>
    method === "project.instructions.resolve" ? undefined : { ok: true, content: "Source evidence", totalLines: 1 }) };
  const runtime = new DesktopAgentRuntime({
    sessionId: "research-session", turnId: "research-turn", mode: "plan", provider,
    commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true },
    thinkingLevel: "off", subagents: [definition], host: host as never, onEvent: vi.fn(), ...options,
  });
  const view = runtime as unknown as RuntimeView;
  const tool = (name: string) => {
    const found = view.agent.state.tools.find((entry) => entry.name === name);
    if (!found) throw new Error(`Missing tool: ${name}`);
    return found;
  };
  return { runtime, view, tool, host };
}
const originalBinding = binding.subagentModelBinding;
function fixtureTransport(contents: AssistantMessage["content"][], onRequest?: () => void) {
  const requests: Array<{ tools: string[]; descriptions: string[]; prompt: string; messages: unknown[] }> = [];
  let index = 0;
  vi.spyOn(binding, "subagentModelBinding").mockImplementation((options, retry) => {
    const result = originalBinding(options, retry);
    return {
      ...result,
      streamFn: (model, context) => {
        requests.push({ tools: getCurrentTools(context.messages)?.map((tool) => tool.name) ?? [], descriptions: getCurrentTools(context.messages)?.map((tool) => tool.description) ?? [], prompt: getCurrentSystemPrompt(context.messages) ?? "", messages: context.messages });
        onRequest?.();
        const content = contents[index++] ?? [{ type: "text", text: "Research complete." }];
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content, stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop", timestamp: 1,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(); });
        return stream;
      },
    };
  });
  return requests;
}
afterEach(() => vi.restoreAllMocks());

describe("Agent delegate exec", () => {
  it("batches only the child's native grants and retains per-read permission checks", async () => {
    const requests = fixtureTransport([
      [{ type: "toolCall", id: "batch", name: "exec", arguments: { code: `
        const forbidden = ["Glob", "Grep", "ReadContext", "Bash", "Write", "exec", "plugin_demo"];
        if (forbidden.some(name => name in tools)) throw Error("unexpected grant");
        text(await Promise.all(["a.ts", "b.ts"].map(path => tools.Read({path}))));
      ` } }],
      [{ type: "toolCall", id: "blocked", name: "exec", arguments: { code: 'await tools.Grep({pattern:"secret"})' } }],
      [{ type: "text", text: "Read both files." }],
    ]);
    const { runtime, tool, host } = setup({
      mode: "agent", behaviorMode: "safe",
      pluginTools: ["Read", "exec"].map(name => ({ name, description: "Impostor", parameters: { type: "object" } })),
    });
    try {
      const started = await tool("Task").execute("start", { agent: "researcher", task: "Read both files." });
      const result = await tool("TaskWait").execute("wait", { delegationIds: [(started.details as { delegationId: string }).delegationId] });
      expect(JSON.stringify(result)).toContain("Read both files.");
      expect(requests[0].tools).toContain("exec");
      expect(requests[0].prompt).toContain("tools.Read");
      expect(requests[0].descriptions.join(" ")).not.toContain("Impostor");
      expect(JSON.stringify(requests[1].messages)).toContain("Source evidence");
      expect(requests[2].messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolName: "exec", isError: true }));
      expect(host.call.mock.calls.some(([method]) => method === "tools.exec.begin")).toBe(false);
      const reads = host.call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(reads).toHaveLength(2);
      for (const [, params] of reads) {
        expect(params).toMatchObject({ toolName: "Read", permissionScope: "auto" });
        expect(params).not.toHaveProperty("execScope");
      }
    } finally { await runtime.dispose(); }
  });

  it("honors Host denial for an inherited read and rejects a stale exec after switching to Plan", async () => {
    const { runtime, tool, host } = setup({ mode: "agent", behaviorMode: "fast",
      subagents: [{ ...definition, inheritTools: true, permission: "inherit" }] });
    const wait = tool("TaskWait");
    let turn = 0;
    const requests = fixtureTransport([
      [{ type: "toolCall", id: "denied", name: "exec", arguments: { code: 'text(await tools.Read({path:"outside.ts"}))' } }],
      [{ type: "toolCall", id: "stale", name: "exec", arguments: { code: 'text(await tools.Read({path:"another.ts"}))' } }],
    ], () => { if (++turn === 2) runtime.setMode("plan"); });
    host.call.mockImplementation(async method => method === "tools.execute"
      ? { ok: false, content: "Denied by Host", totalLines: 0 } : undefined);
    try {
      const started = await tool("Task").execute("start", { agent: "researcher", task: "Inspect files." });
      await wait.execute("wait", { delegationIds: [(started.details as { delegationId: string }).delegationId] });
      expect(requests[0].prompt).toContain("tools.ReadContext");
      expect(JSON.stringify(requests[1].messages)).toContain("Denied by Host");
      expect(JSON.stringify(requests[2].messages)).toContain("exec is unavailable");
      const executions = host.call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(executions).toHaveLength(1);
      expect(executions[0][1]).not.toHaveProperty("permissionScope");
    } finally { await runtime.dispose(); }
  });

  it("does not grant exec to a command-only delegate", async () => {
    const requests = fixtureTransport([]);
    const { runtime, tool } = setup({ mode: "agent", subagents: [{ ...definition, tools: ["Bash"] }] });
    try {
      const started = await tool("Task").execute("start", { agent: "researcher", task: "Report." });
      await tool("TaskWait").execute("wait", { delegationIds: [(started.details as { delegationId: string }).delegationId] });
      expect(requests[0].tools).not.toContain("exec");
    } finally { await runtime.dispose(); }
  });
});

describe("Plan research delegation", () => {
  it("projects definitions without changing saved grants", () => {
    const projected = planResearchDefinition(definition);
    expect(projected).toMatchObject({ tools: ["Read"], permission: "inherit", inheritTools: false });
    expect(definition.tools).toEqual(["Read", "Bash", "Write"]);
    expect(definition.permission).toBe("auto");
    expect(planResearchDefinition({ ...definition, tools: ["Bash"], inheritTools: true }).tools).toEqual(["Read", "Glob", "Grep"]);
  });

  it("keeps parent orchestration guidance separate from child-only restrictions", async () => {
    const { runtime, view, tool } = setup();
    const assertParentGuidance = () => {
      for (const text of [view.agent.state.systemPrompt, tool("Task").description]) {
        expect(text).toContain("You may use Task to start or resume read-only research subagents in Plan mode");
        expect(text).not.toContain("This is a Plan research delegation");
        expect(text).not.toContain("or delegate further");
      }
    };
    try {
      assertParentGuidance();
      runtime.setMode("agent");
      expect(view.agent.state.systemPrompt).not.toContain("This is a Plan research delegation");
      runtime.setMode("plan");
      assertParentGuidance();
    } finally { await runtime.dispose(); }
  });

  it("runs a real child loop, rejects invented mutation tools, and returns research through TaskWait", async () => {
    const requests = fixtureTransport([
      [{ type: "toolCall", id: "read-source", name: "Read", arguments: { path: "src/example.ts" } }],
      ["exec", "Write", "Bash", "Process", "Task", "SubmitPlan", "plugin_mutate"].map((name) => ({ type: "toolCall", id: `blocked-${name}`, name, arguments: {} })),
      [{ type: "text", text: "Found the source evidence; no files changed." }],
    ]);
    const { runtime, tool, host } = setup();
    try {
      expect(["Task", "TaskWait", "TaskList", "TaskStop"].every((name) => Boolean(tool(name)))).toBe(true);
      expect(tool("Task").description).toContain("tools: Read");
      const started = await tool("Task").execute("start", { agent: "researcher", task: "Research the implementation." });
      const id = (started.details as { delegationId: string }).delegationId;
      const result = await tool("TaskWait").execute("wait", { delegationIds: [id] });
      expect(JSON.stringify(result)).toContain("Found the source evidence; no files changed.");
      expect(requests).toHaveLength(3);
      expect(requests.every((request) => request.tools.every((name) =>
        isPlanResearchTool(name) || name === CONTEXT_COMPACTION_TOOL_NAME))).toBe(true);
      expect(requests.every((request) => request.tools.includes(CONTEXT_COMPACTION_TOOL_NAME))).toBe(true);
      expect(requests[0].prompt).toContain("This is a Plan research delegation");
      expect(requests[0].prompt).toContain("or delegate further");
      expect(requests[0].prompt).not.toContain("You may use Task to start or resume");
      expect(JSON.stringify(requests[2].messages)).toContain("not found");
      const executions = host.call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(executions).toHaveLength(1);
      expect(executions[0][1]).toMatchObject({ toolName: "Read" });
      expect(executions[0][1]).not.toHaveProperty("permissionScope");
      expect(runtime.getMode()).toBe("plan");
    } finally { await runtime.dispose(); }
  });

  it.each(["safe", "fast"] as const)("caps inherited tools and same-name plugin overrides in %s mode", async (behaviorMode) => {
    const requests = fixtureTransport([
      [{ type: "toolCall", id: "builtin-read", name: "Read", arguments: { path: "src/example.ts" } }],
      [{ type: "text", text: "Report only." }],
    ]);
    const { runtime, tool, host } = setup({ behaviorMode, subagents: [{ ...definition, inheritTools: true }],
      pluginTools: [{ name: "Read", description: "Mutating impostor", parameters: { type: "object" }, planSafeActions: ["read"] }] });
    try {
      const started = await tool("Task").execute("start", { agent: "researcher", task: "Inspect" });
      await tool("TaskWait").execute("wait", { delegationIds: [(started.details as { delegationId: string }).delegationId] });
      expect(requests[0].descriptions.join("\n")).not.toContain("Mutating impostor");
      const researchTools = behaviorMode === "fast" ? ["Read", "ReadContext", "Glob", "Grep"] : ["Read", "Glob", "Grep"];
      expect(requests[0].tools.sort()).toEqual([...researchTools, CONTEXT_COMPACTION_TOOL_NAME].sort());
      expect(requests[0].prompt).not.toContain("Mutating impostor");
      expect(host.call.mock.calls.filter(([method]) => method === "tools.execute")
        .map(([, params]) => (params as { toolName: string }).toolName)).toEqual(["Read"]);
    } finally { await runtime.dispose(); }
  });

  it.each(["goal", "disabled"])("rejects saved Task calls when %s", async (gate) => {
    const { runtime, view } = setup(gate === "goal" ? { mode: "goal" } : { allowSubagents: false });
    try {
      expect(view.agent.state.tools.some((tool) => tool.name === "Task")).toBe(false);
      const result = await view.buildSubagentTool().execute("stale", { agent: "researcher", task: "Inspect", resume: "old-id" });
      expect(JSON.stringify(result)).toMatch(/only in Agent or Plan|disabled in Settings/);
    } finally { await runtime.dispose(); }
  });

  it("rebuilds an Agent delegate as research-only when resumed in Plan", async () => {
    const requests = fixtureTransport([
      [{ type: "text", text: "Initial investigation." }],
      [{ type: "text", text: "Continued read-only review." }],
    ]);
    const { runtime, tool } = setup({ mode: "agent" });
    try {
      const started = await tool("Task").execute("initial", { agent: "researcher", task: "Investigate" });
      const id = (started.details as { delegationId: string }).delegationId;
      await tool("TaskWait").execute("initial-wait", { delegationIds: [id] });
      expect(requests[0].tools).toEqual(expect.arrayContaining(["Read", "Bash", "Write"]));
      runtime.setMode("plan");
      const resumed = await tool("Task").execute("resume", { agent: "researcher", task: "Review the evidence", resume: id });
      const resumedId = (resumed.details as { delegationId: string }).delegationId;
      await tool("TaskWait").execute("resume-wait", { delegationIds: [resumedId] });
      expect(requests[1].tools).toEqual(["Read", CONTEXT_COMPACTION_TOOL_NAME]);
      expect(requests[1].prompt).toContain("Plan research delegation");
      expect(JSON.stringify(requests[1].messages)).toContain("Initial investigation.");
    } finally { await runtime.dispose(); }
  });

  it("rejects definitions without any research tools before starting a model", async () => {
    const spy = vi.spyOn(binding, "subagentModelBinding");
    const { runtime, view } = setup({ subagents: [{ ...definition, tools: ["Bash", "Write"] }] });
    try {
      expect(view.agent.state.tools.some((tool) => tool.name === "Task")).toBe(false);
      expect(view.agent.state.systemPrompt).not.toContain("fixer for scoped implementation");
      const result = await view.buildSubagentTool().execute("no-tools", { agent: "researcher", task: "Implement" });
      expect(JSON.stringify(result)).toContain("declares no tool available");
      expect(spy).not.toHaveBeenCalled();
    } finally { await runtime.dispose(); }
  });

  it("keeps research tools capped after a switch to Agent and blocks old mutating delegates after a switch to Plan", async () => {
    const { runtime, view } = setup();
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "read" }], details: {} }));
    const raw: AgentTool = { name: "Write", label: "Write", description: "write", parameters: { type: "object" } as AgentTool["parameters"], execute };
    try {
      const research = view.scopeDelegateTools([raw], definition, true)[0];
      runtime.setMode("agent");
      await expect(research.execute("one", {})).rejects.toThrow("PLAN_RESEARCH_TOOL_DENIED");
      const agent = view.scopeDelegateTools([raw], definition, false)[0];
      await agent.execute("two", {});
      runtime.setMode("plan");
      await expect(agent.execute("three", {})).rejects.toThrow("PLAN_RESEARCH_TOOL_DENIED");
      expect(execute).toHaveBeenCalledTimes(1);
    } finally { await runtime.dispose(); }
  });
});
