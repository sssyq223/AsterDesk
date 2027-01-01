import { afterEach, expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
import { genericModelConfig } from "./model-capabilities.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type WireItem = { role?: string; type?: string; content?: unknown };
type Wire = { input: WireItem[]; tools: unknown[]; prompt_cache_key?: string };

function response(round: number): string {
  const target = round <= 2 ? "a" : round <= 5 ? "b" : undefined;
  const write = target && round % 3 !== 0;
  const item = write
    ? { type: "function_call", id: `fc_${round}`, call_id: `call_${round}`, name: "Write",
      arguments: JSON.stringify({ path: `/external/${target}/file.ts`, content: `source ${target}\n` }), status: "completed" }
    : { type: "message", id: `msg_${round}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Completed.", annotations: [] }] };
  return [
    { type: "response.created", response: { id: `resp_${round}`, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `resp_${round}`, status: "completed", output: [item],
      usage: { input_tokens: 120, output_tokens: 5, total_tokens: 125 } } },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

it.each([false, true])("preserves Responses prefixes while reviewing replacement directory rules (reasoning: %s)", async reasoning => {
  const requests: Wire[] = [];
  const executions: unknown[] = [];
  const errors: unknown[] = [];
  const ruleA = "DIRECTORY A RULE: review before writing. ".repeat(800).trimEnd();
  const ruleB = "DIRECTORY B RULE: preserve exact content.";
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe("http://offline.invalid/v1/responses");
    if (typeof init?.body !== "string") throw new Error("Expected JSON fixture");
    requests.push(JSON.parse(init.body));
    if (requests.length > 7) throw new Error("Unexpected request");
    // The first mutation in each directory must wait for a model request
    // containing its authentic review receipt and system-level rule update.
    if (requests.length === 2) expect(executions).toHaveLength(0);
    if (requests.length === 5) expect(executions).toHaveLength(1);
    return new Response(response(requests.length), { headers: { "content-type": "text/event-stream" } });
  });
  const runtime = new DesktopAgentRuntime({
    sessionId: "instruction-prefix", mode: "agent", thinkingLevel: "off", allowSubagents: false,
    taskProgressEnabled: false,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1",
      apiStyle: "responses", apiKey: "fixture", supportsReasoning: reasoning, supportedThinkingLevels: ["off"],
      modelConfig: { ...genericModelConfig("fixture", "http://offline.invalid/v1"), reasoning },
    },
    projectPath: "/synthetic-fixture",
    projectInstructions: { entries: [{ source: "AGENTS.md", content: "INITIAL PROJECT RULE" }] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { async call<T>(method: string, params?: unknown): Promise<T> {
      let result: unknown = {};
      if (method === "memory.settings.get") result = { active: false };
      if (method === "project.instructions.resolve") {
        const path = (params as { path: string }).path;
        result = { entries: [{ source: "AGENTS.md", content: path.includes("/a/") ? ruleA : ruleB }] };
      }
      if (method === "tools.execute") { executions.push(params); result = { ok: true, content: "done" }; }
      return result as T;
    } },
    onEvent: ({ event }) => { if (event.type === "error") errors.push(event.error); },
  });
  try {
    await runtime.prompt("Write the authorized file in directory A after reviewing its rules.");
    expect(requests).toHaveLength(3);
    await runtime.prompt("Now write the authorized file in directory B after reviewing its rules.");
    expect(requests).toHaveLength(6);
    await runtime.prompt("Report completion without further edits.");
    expect(errors).toEqual([]);
    expect(requests).toHaveLength(7);
    expect(executions).toEqual(["a", "b"].map((target, index) => expect.objectContaining({
      sessionId: "instruction-prefix", toolName: "Write", toolCallId: `call_${index * 3 + 2}|fc_${index * 3 + 2}`,
      args: { path: `/external/${target}/file.ts`, content: `source ${target}\n` },
    })));
    for (let index = 1; index < requests.length; index++) {
      const previous = requests[index - 1];
      expect(JSON.stringify(requests[index].input.slice(0, previous.input.length)) === JSON.stringify(previous.input),
        `Request ${index + 1} must preserve all previous input items`).toBe(true);
      expect(requests[index].tools).toEqual(previous.tools);
      expect(requests[index].prompt_cache_key).toBe(previous.prompt_cache_key);
    }
    for (const [index, rule, superseded] of [[1, ruleA, "INITIAL PROJECT RULE"], [4, ruleB, ruleA]] as const) {
      const added = requests[index].input.slice(requests[index - 1].input.length);
      const update = added.find(item => item.role === (reasoning ? "developer" : "system"));
      expect(typeof update?.content === "string" && update.content.includes('Updated system prompt section "asterdesk.prompt.project":')).toBe(true);
      expect(typeof update?.content === "string" && update.content.includes(rule)).toBe(true);
      expect(typeof update?.content === "string" && update.content.includes(superseded)).toBe(false);
      expect(JSON.stringify(added).includes("This operation was not executed.")).toBe(true);
      expect(JSON.stringify(added).includes("asterdesk-instruction-review:")).toBe(true);
    }
    expect(requests.flatMap(request => request.input).some(item => item.type === "additional_tools")).toBe(false);
    expect(requests[0].tools.length).toBeGreaterThan(0);
  } finally { await runtime.dispose(); }
});
