import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type Context, type ToolCall } from "@earendil-works/pi-ai";
import type { AgentEventEnvelope, SubagentDefinition } from "@asterdesk/shared";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";
import { usageToPi } from "./agent-messages.js";
import type { SessionExpertPrompt } from "./session-expert.js";

const provider: AgentRuntimeOptions["provider"] = { id: "fixture", name: "Fixture", modelId: "parent", baseUrl: "https://fixture.invalid/v1",
  apiKey: "fixture", supportsReasoning: true, supportedThinkingLevels: ["off", "low"], apiStyle: "openai-chat" };
const globalAgent: SubagentDefinition = { name: "explorer", description: "Global description", tools: [],
  inheritTools: true, source: "builtin", prompt: "Global instructions" };
const local = { name: "Audit_One", description: "Check a document", prompt: "Only child instructions",
  invocationId: "opaque-child-1", privateTools: [{ name: "inspect", description: "Role inspection" }],
  skills: [{ id: "expert:0", name: "Role manual" }], model: "fixture/child", thinkingLevel: "low" };
function expert(inheritGlobal = false, role = { ...local }): SessionExpertPrompt {
  return { binding: { pluginId: "demo", expertId: "review", boundVersion: "v1" }, prompt: "Primary instructions",
    invocationId: "opaque-root", privateTools: [{ name: "primary", description: "Primary private" }],
    skills: [{ id: "expert:0", name: "Primary manual" }], subagents: { inheritGlobal, local: [role] } };
}
const runtimes: DesktopAgentRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  vi.restoreAllMocks();
});
function fixture(options: Partial<AgentRuntimeOptions> = {}) {
  const events: AgentEventEnvelope[] = [];
  const call = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
    if (method === "tools.execute") return { ok: true, content: "Child skill body" };
    if (method === "experts.executeTool") return { text: "Child tool output" };
    return {};
  });
  const runtime = new DesktopAgentRuntime({ sessionId: "review", mode: "agent", provider, thinkingLevel: "off",
    subagentProviders: { "fixture/child": { ...provider, modelId: "child" } }, subagentModelKeys: ["fixture/child"],
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    sessionExpert: expert(), subagents: [globalAgent], pluginSkills: [{ id: "global/manual", name: "Public manual" }],
    pluginTools: [{ name: "plugin_demo_lookup", description: "Public lookup" }],
    host: { call: async <T,>(method: string, params?: unknown) => await call(method, params) as T },
    onEvent: envelope => events.push(envelope), ...options });
  runtimes.push(runtime);
  return { runtime, events, call };
}
function tool(id: string, name: string, args: ToolCall["arguments"]) {
  return { type: "toolCall" as const, id, name, arguments: args };
}
function task(agent = local.name, extra: ToolCall["arguments"] = {}) {
  return tool("launch", "Task", { agent, task: "Review this", ...extra });
}
function drive(runtime: DesktopAgentRuntime, steps: AssistantMessage["content"][]) {
  const requests: Context[] = [];
  vi.spyOn(runtime["models"], "streamSimple").mockImplementation((model, context) => {
    const content = steps[requests.length] ?? [{ type: "text" as const, text: "Done" }];
    requests.push(JSON.parse(JSON.stringify(context)));
    const reason = content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
    const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider,
      model: model.id, content, timestamp: 1, usage: usageToPi(undefined), stopReason: reason };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason, message }); stream.end();
    return stream;
  });
  return requests;
}
type Request = { model: string; tools: Array<{ function: { name: string } }> };
function children(steps: (ReturnType<typeof tool> | undefined)[] = []) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const step = steps[requests.length];
    requests.push(JSON.parse(String(init?.body)));
    const delta = step ? { role: "assistant", tool_calls: [{ index: 0, id: step.id, type: "function",
      function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] } : { role: "assistant", content: "Child report" };
    const chunks = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  return requests;
}
const wait = tool("converge", "TaskWait", { mode: "all" });

describe("invocation-owned expert delegates", () => {
  it("runs a local Task via its own model, JS/MCP bridge and private-only Skill; never replays it", async () => {
    const { runtime, events, call } = fixture({ subagents: [] });
    const parent = drive(runtime, [[task(local.name, { role: "main", invocationId: "fake" })], [wait]]);
    const child = children([tool("private", "expert_inspect", {}),
      tool("manual", "Skill", { id: "expert:0", expertInvocationId: "fake" }),
      tool("foreign", "Skill", { id: "global/manual" }), tool("missing", "Skill", { id: "expert:7" })]);
    await runtime.prompt("Delegate", undefined, "turn-1");
    expect(child[0]?.model).toBe("child");
    expect(child[0].tools.map(t => t.function.name).sort()).toEqual(["Glob", "Grep", "Read", "Skill", "expert_inspect"]);
    expect(JSON.stringify(child[0])).toContain("Only child instructions");
    expect(JSON.stringify(child[0])).toContain("Role manual");
    expect(JSON.stringify(child[0])).not.toMatch(/Public manual|Primary manual|Primary instructions|expert_primary/);
    expect(JSON.stringify(child.at(-1))).toContain("Child tool output");
    expect(JSON.stringify(child.at(-1))).toContain("Child skill body");
    expect(call.mock.calls.filter(([m]) => m === "experts.executeTool")).toEqual([["experts.executeTool", {
      sessionId: "review", invocationId: local.invocationId, name: "inspect", args: {}, toolCallId: "private" }]]);
    expect(call.mock.calls.filter(([m]) => m === "tools.execute")).toEqual([["tools.execute", expect.objectContaining({
      toolName: "Skill", turnId: "turn-1", args: { id: "expert:0", expertInvocationId: local.invocationId } })]]);
    expect(JSON.stringify(parent)).toContain("Child report");
    expect(JSON.stringify(parent)).not.toMatch(/Only child instructions|Role manual|Child skill body|expert_inspect/);
    expect(JSON.stringify([child, parent, events, runtime["transcriptHistory"]])).not.toMatch(/opaque-root|opaque-child/);
    expect(JSON.stringify([events, runtime["transcriptHistory"]]))
      .not.toMatch(/Only child instructions|Role manual|Child skill body|Child tool output|expert_inspect/);
    expect(events.some(envelope => envelope.parentToolCallId)).toBe(false);
    expect(JSON.stringify(events)).toContain("Child report");
    expect(runtime["lastCompactionRequest"]).toBeUndefined();
    expect(runtime["toolCatalog"].has("Task")).toBe(false);
    const id = [...runtime["delegations"].keys()][0];
    expect(runtime["delegationChains"].lookup(id)).toBeUndefined();
    const history = structuredClone(runtime["transcriptHistory"]);
    const ordinary = fixture({ history, sessionExpert: undefined, subagents: [{ ...globalAgent, name: "audit-one" }] }).runtime;
    expect(ordinary["delegationChains"].lookup(id)).toBeUndefined();
    const restarted = fixture({ history, sessionExpert: expert(false, { ...local, invocationId: "replacement" }) }).runtime;
    const retry = drive(restarted, [[task(local.name, { resume: id })]]);
    await restarted.prompt("Retry", undefined, "turn-2");
    expect(restarted["delegations"].size).toBe(0);
    expect(JSON.stringify(retry)).not.toMatch(/Child skill body|Role manual|expert_inspect/);
  });

  it("keeps scheduler handoff separate from a fresh grant for the same role", async () => {
    const first = fixture();
    drive(first.runtime, [[task()], [wait]]);
    const child = children([tool("first", "expert_inspect", {}), undefined, tool("second", "expert_inspect", {})]);
    await first.runtime.prompt("Start", undefined, "turn-1");
    const [resume] = first.runtime["delegations"].keys();
    const next = fixture({ previousRuntime: first.runtime,
      sessionExpert: { ...expert(false, { ...local, invocationId: "replacement" }), invocationId: "new-root" } });
    await first.runtime.detachDelegations();
    const parent = drive(next.runtime, [[task(local.name, { resume })], [{ ...task(), id: "fresh" }], [wait]]);
    await next.runtime.prompt("Continue", undefined, "turn-2");
    expect(JSON.stringify(parent[1])).toContain("require a fresh Task");
    expect(JSON.stringify(child[2])).not.toContain("Child tool output");
    expect(next.call.mock.calls.filter(([method]) => method === "experts.executeTool")).toEqual([
      ["experts.executeTool", expect.objectContaining({ invocationId: "replacement", toolCallId: "second" })],
    ]);
  });

  it("filters globals at discovery and execution, and never accepts wildcard or plugin grants", async () => {
    const config = expert();
    config.subagents!.local[0].builtinTools = ["inherit", "*", "Task", "Process", "ToolSearch", "plugin_demo_lookup", "Grep"];
    const { runtime } = fixture({ sessionExpert: config });
    const parent = drive(runtime, [[task("explorer")], [{ ...task(), id: "retry" }], [wait]]);
    const child = children();
    await runtime.prompt("Check", undefined, "turn");
    expect(getCurrentTools(parent[0].messages).find(t => t.name === "Task")?.description).not.toContain("Global description");
    expect(JSON.stringify(parent[1])).toContain("Unknown subagent");
    expect(child[0]?.tools.map(t => t.function.name).sort()).toEqual(["Grep", "Skill", "expert_inspect"]);
  });

  it("preserves an inherited delegate without giving it any role or primary resource", async () => {
    const { runtime, call, events } = fixture({ sessionExpert: expert(true) });
    const parent = drive(runtime, [[task("explorer")], [wait]]);
    const child = children([tool("spoof", "Skill", { id: "expert:0", expertInvocationId: "fake" })]);
    await runtime.prompt("Check", undefined, "turn");
    expect(JSON.stringify(parent[0])).toContain("Global description");
    expect(JSON.stringify(child[0])).toContain("Public manual");
    expect(JSON.stringify(child[0])).not.toMatch(/Role manual|Primary manual|expert_inspect|expert_primary/);
    expect(call.mock.calls.some(([m]) => m === "tools.execute" || m === "experts.executeTool")).toBe(false);
    expect(events.some(envelope => envelope.agentName === "explorer" &&
      envelope.event.type === "message_end" && envelope.event.message.content === "Child report")).toBe(true);
  });

  it("does not treat another definition's model pin as a delegation opt-in", async () => {
    const { runtime, call } = fixture({ subagentModelKeys: [] });
    const parent = drive(runtime, [[task()]]);
    const child = children();
    await runtime.prompt("Try an unapproved model", undefined, "turn");
    expect(call.mock.calls).toContainEqual(["provider.resolveSubagentModel", { key: local.model }]);
    expect(JSON.stringify(parent[1])).toContain("not available for delegation");
    expect(child).toHaveLength(0);
  });

  it.each(["Skill", "expert_inspect"])("retires an in-flight %s on Stop, ignoring late results and stale calls", async name => {
    const { runtime, call, events } = fixture();
    let entered!: () => void, release!: () => void;
    const pending = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    call.mockImplementation(async method => {
      if (method !== "tools.execute" && method !== "experts.executeTool") return {};
      entered();
      await blocked;
      return { text: "retired output", ok: true, content: "retired output" };
    });
    const requests = drive(runtime, [[task()], [wait]]);
    const child = children([tool("pending", name, name === "Skill" ? { id: "expert:0" } : {})]);
    const run = runtime.prompt("Start a delegate", undefined, "turn-1");
    try {
      await pending;
      await Promise.all([runtime.abort(), run]);
      expect(runtime.getStatus().runningSubagents).toBeUndefined();
      expect(getCurrentTools(runtime["agent"].state.messages).map(t => t.name)).not.toContain("Task");
      const record = [...runtime["delegations"].values()][0];
      expect(record.status).toBe("stopped");
      expect(runtime["delegationChains"].lookup(record.delegationId)).toBeUndefined();
    } finally { release(); }
    await runtime.prompt("Continue", undefined, "turn-2");
    expect(getCurrentTools(requests[requests.length - 1].messages).some(t => t.name === "Task")).toBe(false);
    expect(child).toHaveLength(1);
    expect(JSON.stringify([requests, events, child])).not.toMatch(/retired output|opaque-child/);
  });

  it("binds two identically named private tools and skills to distinct role invocations", async () => {
    const config = expert();
    config.subagents!.local.push({ ...local, name: "Verify", invocationId: "opaque-child-2", builtinTools: [] });
    const { runtime, call } = fixture({ sessionExpert: config });
    drive(runtime, [[task()], [wait], [{ ...task("Verify"), id: "launch-again" }], [{ ...wait, id: "wait-again" }]]);
    const child = children([tool("one", "expert_inspect", {}), tool("manual", "Skill", { id: "expert:0" }),
      undefined, tool("two", "expert_inspect", {}), tool("manual2", "Skill", { id: "expert:0" })]);
    await runtime.prompt("Inspect twice", undefined, "turn");
    expect(child.at(-1)?.tools.map(t => t.function.name).sort()).toEqual(["Skill", "expert_inspect"]);
    expect(call.mock.calls.filter(([method]) => method === "experts.executeTool").map(([, params]) => params))
      .toEqual([expect.objectContaining({ invocationId: local.invocationId }), expect.objectContaining({ invocationId: "opaque-child-2" })]);
    expect(call.mock.calls.filter(([method]) => method === "tools.execute").map(([, params]) => params))
      .toEqual([local.invocationId, "opaque-child-2"].map(expertInvocationId =>
        expect.objectContaining({ args: { id: "expert:0", expertInvocationId } })));
  });

  it("rejects ambiguous names and shared grants", () => {
    expect(() => fixture({ sessionExpert: expert(true), subagents: [{ ...globalAgent, name: "audit-one" }] })).toThrow(/conflict/i);
    expect(() => fixture({ sessionExpert: expert(false, { ...local, invocationId: "opaque-root" }) })).toThrow(/invocation/i);
  });

  it("does not open roles to a disabled, remote, native, ungranted or non-Agent parent", () => {
    for (const options of [{ mode: "plan" as const }, { mode: "goal" as const }, { allowSubagents: false },
      { sessionId: "remote:review" }, { sessionId: "native-pi:review" }, { sessionExpert: { ...expert(), invocationId: undefined } }]) {
      const { runtime } = fixture(options);
      expect(runtime["toolCatalog"].get("Task")?.description ?? "").not.toContain(local.description);
    }
    expect(() => fixture({ assistantCoordinator: true })).toThrow("Coordinator");
  });
});
