import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { Agent } from "@earendil-works/pi-agent-core";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "../runtime.js";
import type { RuntimeHost } from "../host-client.js";
import { BROWSER_PLUGIN_TOOL_NAME, BROWSER_REPL_TOOL_NAME } from "./tool.js";

const browser = { name: BROWSER_PLUGIN_TOOL_NAME, description: "Offline native browser boundary", risk: "high" as const,
  parameters: Type.Object({ action: Type.String(), uid: Type.Optional(Type.String()), text: Type.Optional(Type.String()), timeoutMs: Type.Optional(Type.Integer()), snapshotAfter: Type.Optional(Type.Boolean()), title: Type.Optional(Type.String()) }, { additionalProperties: false }) };
const runtimes: DesktopAgentRuntime[] = [];
function fixture(overrides: Partial<AgentRuntimeOptions> = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const host: RuntimeHost = { async call<T>(method: string, input?: unknown): Promise<T> {
    let reply: unknown = {};
    if (method === "memory.settings.get") reply = { active: false };
    if (method === "tools.execute") {
      const params = input as Record<string, unknown>;
      expect(params.toolName).toBe(BROWSER_PLUGIN_TOOL_NAME);
      calls.push(params);
      const args = params.args as Record<string, unknown>;
      reply = { ok: true, content: { ok: true, action: args.action, ready: true, uid: "name-1", count: calls.length } };
    }
    return reply as T;
  } };
  const options: AgentRuntimeOptions = { host, sessionId: "repl-fixture", mode: "agent", thinkingLevel: "off", pluginTools: [browser],
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiStyle: "chat_completions", apiKey: "offline", baseUrl: "http://offline.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    onEvent: () => {}, ...overrides };
  const runtime = new DesktopAgentRuntime(options);
  runtimes.push(runtime);
  const agent = (runtime as unknown as { agent: Agent }).agent;
  const discover = async () => {
    const search = agent.state.tools.find(tool => tool.name === "ToolSearch");
    expect(search).toBeDefined();
    let discoverRound = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream(discoverRound++ === 0 ? { name: "ToolSearch", args: { query: BROWSER_REPL_TOOL_NAME } } : undefined), { headers: { "content-type": "text/event-stream" } })));
    await runtime.prompt("Activate the discovered tool.");
    const tool = agent.state.tools.find(tool => tool.name === BROWSER_REPL_TOOL_NAME);
    expect(tool).toBeDefined();
    return tool!;
  };
  return { runtime, agent, calls, discover };
}
function stream(tool?: { name: string; args: unknown }, id = "fixture") {
  const delta = tool ? { tool_calls: [{ index: 0, id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: "Completed browser script." };
  return `data: ${JSON.stringify({ id: "chatcmpl_fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: "chatcmpl_fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`;
}
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(runtimes.splice(0).map(runtime => runtime.dispose())); });

describe("BrowserREPL real runtime and worker user path", () => {
  it("executes the advertised action, condition wait and result check in one discovered REPL cell", async () => {
    const f = fixture();
    const tool = await f.discover();
    expect(f.agent.state.systemPrompt).toContain("tab.wait({text");
    const example = tool.description.match(/Example: `([^`]+)`/);
    expect(example).not.toBeNull();
    const result = await tool.execute("batch", { code: example![1] });
    expect(f.calls.map(call => call.args)).toEqual([
      { action: "click", uid: "send-1", snapshotAfter: false },
      { action: "wait", text: "Message sent", timeoutMs: 10000 },
      { action: "snapshot" },
    ]);
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("snapshot") })]);
  });

  it("discovers on demand, retains functions across cells, dispatches through Host and resets without native actions", async () => {
    const f = fixture();
    expect(f.agent.state.tools.map(tool => tool.name)).not.toContain(BROWSER_REPL_TOOL_NAME);
    expect(f.agent.state.systemPrompt).toContain(BROWSER_REPL_TOOL_NAME);
    const catalogLine = f.agent.state.systemPrompt.split("\n").find(line => line.startsWith("- BrowserREPL:"));
    expect(catalogLine).toContain("multi-step");
    expect(catalogLine).toContain("coordinate mouse");
    expect(f.agent.state.systemPrompt).toContain("tab.mouse");
    const steps = [
      { name: "ToolSearch", args: { query: BROWSER_REPL_TOOL_NAME } },
      { name: BROWSER_REPL_TOOL_NAME, args: { code: 'const page = tab; let n = 0; function read(){ n++; return page.snapshot(); } const first = await read(); if (first.ready) { for (const value of ["one", "two"]) await page.fill({uid:first.uid,text:value}); } text(n);' } },
      { name: BROWSER_REPL_TOOL_NAME, args: { code: 'text(await read()); text(n);' } },
      { name: BROWSER_REPL_TOOL_NAME, args: { action: "reset" } },
    ];
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (!String(input).startsWith("http://offline.invalid/")) throw new Error("Live networking forbidden");
      if (requests > steps.length) throw new Error("Unexpected provider round");
      const step = steps[requests++];
      return new Response(stream(step, `fixture-${requests}`), { headers: { "content-type": "text/event-stream" } });
    }));
    await f.runtime.prompt("Use BrowserREPL to fill the name twice and inspect it in a later cell, then reset.");
    expect(requests).toBe(5);
    expect(f.calls.map(call => (call.args as Record<string, unknown>).action)).toEqual(["snapshot", "fill", "fill", "snapshot"]);
    expect(f.calls.every(call => call.sessionId === "repl-fixture" && call.mode === "agent" && typeof call.turnId === "string")).toBe(true);
    expect(new Set(f.calls.map(call => call.toolCallId)).size).toBe(4);
    const results = f.agent.state.messages.filter(message => message.role === "toolResult" && message.toolName === BROWSER_REPL_TOOL_NAME);
    expect(results).toHaveLength(3);
    expect(results[1]).toMatchObject({ isError: false, details: { status: "completed", calls: [{ action: "snapshot", status: "ok" }] } });
    expect(JSON.stringify(results[1])).toContain("\\n2");
    expect(f.runtime.canHibernate()).toBe(true);
  }, 15000);

  it("blocks stale references in Plan/Goal and keeps Stop reusable after clearing bindings", async () => {
    const f = fixture();
    const tool = await f.discover();
    await tool.execute("state", { code: "let retained = 3;" });
    expect(f.runtime.canHibernate()).toBe(false);
    for (const mode of ["plan", "goal"] as const) {
      f.runtime.setMode(mode);
      expect(f.agent.state.tools.some(tool => tool.name === BROWSER_REPL_TOOL_NAME)).toBe(false);
      expect(await tool.execute("stale", { code: "await tab.snapshot();" })).toMatchObject({ details: { status: "failed" } });
    }
    await f.runtime.abort();
    f.runtime.setMode("agent");
    await f.discover();
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream(requests++ === 0 ? { name: BROWSER_REPL_TOOL_NAME, args: { code: "text(typeof retained); await tab.snapshot();" } } : undefined), { headers: { "content-type": "text/event-stream" } })));
    await f.runtime.prompt("Inspect the browser after Stop.");
    expect(f.calls).toHaveLength(1);
    const results = f.agent.state.messages.filter(message => message.role === "toolResult" && message.toolName === BROWSER_REPL_TOOL_NAME);
    expect(JSON.stringify(results)).toContain("undefined");
    expect(f.runtime.canHibernate()).toBe(false);
    await f.runtime.abort();
    expect(f.runtime.canHibernate()).toBe(true);
  }, 15000);

  it("is absent without the Browser plugin and for the assistant coordinator", () => {
    for (const override of [{ pluginTools: [] }, { assistantCoordinator: true }]) {
      const f = fixture(override);
      expect(f.agent.state.systemPrompt).not.toContain(BROWSER_REPL_TOOL_NAME);
      expect(f.agent.state.tools.some(tool => tool.name === BROWSER_REPL_TOOL_NAME)).toBe(false);
    }
  });
});
