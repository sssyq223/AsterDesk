import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai";
import type { Agent } from "@earendil-works/pi-agent-core";
import { DesktopAgentRuntime } from "../runtime.js";
import type { RuntimeHost } from "../host-client.js";

const PATHS = ["apps/desktop/src", "packages/agent-runtime/src", "crates/host-core/src"];
const SCRIPT = `const results = await Promise.all([
  tools.Grep({ pattern: "TODO", path: "apps/desktop/src", headLimit: 10 }),
  tools.Grep({ pattern: "TODO", path: "packages/agent-runtime/src", headLimit: 10 }),
  tools.Grep({ pattern: "TODO", path: "crates/host-core/src", headLimit: 10 })
]); text(results);`;

type WireRequest = {
  parallel_tool_calls?: boolean;
  tools: Array<{ type: string; name?: string; function?: { name: string } }>;
  messages?: Array<{ role?: string }>;
  input?: Array<{ type?: string }>;
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function responseBody(api: string, first: boolean, tool: { name: string; arguments: unknown } = { name: "exec", arguments: { code: SCRIPT } }): string {
  if (api === "chat_completions") {
    const delta = first
      ? { tool_calls: [{ index: 0, id: "call_" + tool.name, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }
      : { content: "Completed all three searches." };
    return `data: ${JSON.stringify({ id: "chatcmpl_fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ id: "chatcmpl_fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`;
  }
  const item = first
    ? { type: "function_call", id: "fc_exec", call_id: "call_exec", name: "exec", arguments: JSON.stringify({ code: SCRIPT }), status: "completed" }
    : { type: "message", id: "msg_final", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "Completed all three searches.", annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "resp_fixture", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("exec through the real provider/runtime boundary", () => {
  it.each(["safe", "fast"] as const)("reads and edits through one workflow with saved %s configuration", async (behaviorMode) => {
    const requests: WireRequest[] = [];
    const executions: unknown[] = [];
    const edit = { path: "a.ts", tag: "ABCD", ops: "PUT 1.=1:\n+const value = 2;" };
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      if (!String(input).startsWith("http://offline.invalid/") || typeof init?.body !== "string") {
        throw new Error("Only the offline fixture provider is allowed.");
      }
      requests.push(JSON.parse(init.body) as WireRequest);
      if (requests.length > 3) throw new Error("Unexpected extra provider round.");
      const tool = requests.length === 1
        ? { name: "exec", arguments: { code: 'text(await tools.Read({path:"a.ts",offset:0,limit:1}));' } }
        : { name: "Edit", arguments: edit };
      const body = responseBody("chat_completions", requests.length < 3, tool)
        .replaceAll("Completed all three searches.", "Updated a.ts.");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }));
    const host: RuntimeHost = {
      async call<T>(method: string, params?: unknown): Promise<T> {
        let result: unknown = {};
        if (method === "tools.exec.begin") result = { scope: "read-scope" };
        if (method === "project.instructions.resolve") result = { entries: [] };
        if (method === "memory.settings.get") result = { active: false };
        if (method === "tools.execute") {
          if (!params || typeof params !== "object" || !("toolName" in params)) throw new Error("Invalid tool call");
          executions.push(params);
          result = params.toolName === "Read"
            ? { ok: true, content: { content: "[a.ts#ABCD]\n1:const value = 1;", tag: "ABCD", totalLines: 1 } }
            : { ok: true, content: { tag: "CDEF", changeStats: { added: 1, removed: 1 } } };
        }
        return result as T;
      },
    };
    const runtime = new DesktopAgentRuntime({
      host, sessionId: "unified-edit", mode: "agent", behaviorMode, thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiStyle: "chat_completions", baseUrl: "http://offline.invalid/v1", apiKey: "offline", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      onEvent: () => {},
    });
    try {
      await runtime.prompt("Read a.ts and change value to 2.");
      const view = runtime as unknown as { agent: Agent };
      expect(executions, JSON.stringify(view.agent.state.messages.filter(message => message.role === "toolResult"))).toEqual([
        expect.objectContaining({ toolName: "Read", args: { path: "a.ts", offset: 0, limit: 1 }, execScope: "read-scope" }),
        expect.objectContaining({ toolName: "Edit", args: edit }),
      ]);
      expect(requests).toHaveLength(3);
      for (const request of requests) {
        const names = request.tools.map(tool => tool.function?.name ?? tool.name);
        expect(names).toEqual(expect.arrayContaining(["exec", "Edit", "Write"]));
        expect(names).not.toContain("PatchEdit");
        expect(names).not.toContain("ReadContext");
        expect(JSON.stringify(request)).toContain("Scope exploration to relevant code");
      }
      const { agent } = runtime as unknown as { agent: Agent };
      expect(JSON.stringify(agent.state.messages.at(-1))).toContain("Updated a.ts.");
    } finally { await runtime.dispose(); }
  });

  it("revokes captured exec references during mode changes and excludes coordinators", async () => {
    const host: RuntimeHost = { async call<T>(): Promise<T> { return {} as T; } };
    const options: ConstructorParameters<typeof DesktopAgentRuntime>[0] = {
      host, sessionId: "exec-mode-fixture", mode: "agent", thinkingLevel: "off",
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "offline", baseUrl: "http://offline.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      onEvent: () => {},
    };
    const runtime = new DesktopAgentRuntime(options);
    const coordinator = new DesktopAgentRuntime({ ...options, assistantCoordinator: true });
    try {
      const { agent } = runtime as unknown as { agent: Agent };
      const exec = agent.state.tools.find((tool) => tool.name === "exec")!;
      for (const mode of ["plan", "goal"] as const) {
        runtime.setMode(mode);
        const declared = getCurrentTools(agent.state.messages);
        expect(declared.map(tool => tool.name)).not.toContain("exec");
        expect(declared.slice().sort((a, b) => a.name.localeCompare(b.name)))
          .toEqual(agent.state.tools.map(toToolDeclaration).slice().sort((a, b) => a.name.localeCompare(b.name)));
        expect(agent.state.tools.some((tool) => tool.name === "exec")).toBe(false);
        expect(await exec.execute("stale-exec", { code: 'await tools.Read({path:"a"});' })).toMatchObject({ details: { status: "failed" } });
      }
      runtime.setMode("agent");
      expect(getCurrentTools(agent.state.messages).slice().sort((a, b) => a.name.localeCompare(b.name)))
        .toEqual(agent.state.tools.map(toToolDeclaration).slice().sort((a, b) => a.name.localeCompare(b.name)));
      expect(agent.state.tools.some((tool) => tool.name === "exec")).toBe(true);
      expect((coordinator as unknown as { agent: Agent }).agent.state.tools.some((tool) => tool.name === "exec")).toBe(false);
    } finally { await runtime.dispose(); await coordinator.dispose(); }
  });

  it.each([
    ["responses", "gpt-6.1-sol", "safe"],
    ["responses", "gpt-6.1-sol", "fast"],
    ["chat_completions", "deepseek-v4.1-flash", "fast"],
    ["chat_completions", "glm-4.7", "safe"],
  ] as const)("runs three overlapping searches via one exec in %s / %s / %s", async (apiStyle, modelId, behaviorMode) => {
    const requests: WireRequest[] = [];
    const executed: string[] = [];
    const scopeEvents: string[] = [];
    const allStarted = deferred();
    const release = deferred();
    let finished = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      if (!String(input).startsWith("http://offline.invalid/")) throw new Error("Live networking is forbidden in this fixture.");
      if (typeof init?.body !== "string") throw new Error("Expected a JSON provider request.");
      requests.push(JSON.parse(init.body) as WireRequest);
      if (requests.length > 2) throw new Error("Unexpected extra provider round.");
      return new Response(responseBody(apiStyle, requests.length === 1), { headers: { "content-type": "text/event-stream" } });
    }));
    const host: RuntimeHost = {
      async call<T>(method: string, params?: unknown): Promise<T> {
        let result: unknown = {};
        if (method === "tools.exec.begin" || method === "tools.exec.end") scopeEvents.push(method);
        if (method === "tools.exec.begin") result = { scope: "fixture-scope" };
        if (method === "memory.settings.get") result = { active: false };
        if (method === "tools.execute") {
          if (!params || typeof params !== "object" || !("toolName" in params) || !("args" in params)) throw new Error("Invalid fixture tool call.");
          expect(params.toolName).toBe("Grep");
          expect(params).toMatchObject({ execScope: "fixture-scope" });
          const args = params.args as { path: string };
          executed.push(args.path);
          if (executed.length === 3) allStarted.resolve();
          await release.promise;
          finished++;
          result = { ok: true, content: { count: 0, files: 0, matches: [], truncated: false } };
        }
        return result as T;
      },
    };
    const runtime = new DesktopAgentRuntime({
      host, sessionId: "exec-fixture", mode: "agent", behaviorMode, thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", modelId, apiStyle, baseUrl: "http://offline.invalid/v1", apiKey: "offline-fixture", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      onEvent: () => {},
    });
    let running: ReturnType<DesktopAgentRuntime["prompt"]> | undefined;
    try {
      const { agent } = runtime as unknown as { agent: Agent };
      expect(agent.state.tools.map((tool) => tool.name)).toContain("exec");
      for (const name of ["Read", "ReadContext", "Glob", "Grep"]) {
        expect(agent.state.tools.map((tool) => tool.name)).not.toContain(name);
      }
      running = runtime.prompt("Search the three independent source directories using exec and Promise.all.");
      await allStarted.promise;
      expect(requests).toHaveLength(1);
      expect(finished).toBe(0);
      expect(executed).toEqual(PATHS);
      release.resolve();
      await running;
      expect(scopeEvents).toEqual(["tools.exec.begin", "tools.exec.end"]);
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        const names = request.tools.map((tool) => tool.function?.name ?? tool.name);
        expect(names).toContain("exec");
        for (const name of ["Read", "ReadContext", "Glob", "Grep"]) expect(names).not.toContain(name);
      }
      const results = agent.state.messages.filter((message) => message.role === "toolResult");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ toolName: "exec", isError: false, details: { status: "completed", calls: [
        { name: "Grep", status: "ok" }, { name: "Grep", status: "ok" }, { name: "Grep", status: "ok" },
      ] } });
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Completed all three searches." }] });
      expect(requests[0].parallel_tool_calls).toBe(true);
      expect(apiStyle === "responses"
        ? requests[1].input?.filter((item) => item.type === "function_call_output").length
        : requests[1].messages?.filter((item) => item.role === "tool").length).toBe(1);
    } finally {
      release.resolve();
      await running?.catch(() => undefined);
      await runtime.dispose();
    }
  });
});
