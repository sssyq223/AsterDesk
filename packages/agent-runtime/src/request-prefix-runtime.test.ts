import { afterEach, expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
import { genericModelConfig } from "./model-capabilities.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

type Wire = { messages?: unknown[]; input?: unknown[]; tools: unknown[] };
function reply(api: string, round: number, pressureTransition = false, reminderTransition = false): string {
  const call = round === 1 ? { name: "ToolSearch", arguments: { query: "plugin_fixture_inspect" } }
    : round === 2 ? { name: "plugin_fixture_inspect", arguments: {} } : undefined;
  if (api === "chat_completions") {
    const chunk = { id: `reply-${round}`, object: "chat.completion.chunk", model: "fixture" };
    const delta = call ? { tool_calls: [{ index: 0, id: `call-${round}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] } : { content: "Inspection completed." };
    return `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125, prompt_tokens_details: { cached_tokens: 100 } } })}\n\ndata: [DONE]\n\n`;
  }
  const item = call ? { type: "function_call", id: `fc-${round}`, call_id: `call-${round}`, ...call,
    arguments: JSON.stringify(call.arguments), status: "completed" }
    : { type: "message", id: `msg-${round}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Inspection completed.", annotations: [] }] };
  return [
    { type: "response.created", response: { id: `resp-${round}`, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `resp-${round}`, status: "completed", output: [item],
      usage: { input_tokens: reminderTransition ? 119_720 : pressureTransition ? (round <= 2 ? 65_000 : 80_000) : 120,
        output_tokens: 5, total_tokens: reminderTransition ? 119_725 : pressureTransition ? (round <= 2 ? 65_005 : 80_005) : 125,
        input_tokens_details: { cached_tokens: 100 } } } },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

it.each([
  ["chat_completions", false, false, false, false], ["responses", false, false, false, false], ["responses", true, false, false, false],
  ["responses", false, true, false, false], ["responses", false, false, true, false], ["responses", false, false, true, true],
] as const)("diagnoses ToolSearch and execution on the final %s wire (native tools: %s, pressure transition: %s, reminder: %s, reasoning: %s)", async (apiStyle, nativeTools, pressureTransition, reminderTransition, reasoning) => {
  vi.stubEnv("ASTERDESK_REQUEST_DIAGNOSTICS", "1");
  const logs: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => { logs.push(String(chunk)); return true; });
  const requests: Wire[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toMatch(/^http:\/\/offline.invalid\//);
    if (typeof init?.body !== "string") throw new Error("Expected JSON fixture");
    requests.push(JSON.parse(init.body));
    if (requests.length > 4) throw new Error("Unexpected request");
    return new Response(reply(apiStyle, requests.length, pressureTransition, reminderTransition), { headers: { "content-type": "text/event-stream" } });
  });
  const executions: unknown[] = [], errors: unknown[] = [];
  const projectRule = "PRIVATE PROJECT RULE: use synthetic fixtures";
  const runtime = new DesktopAgentRuntime({
    sessionId: "private-session", mode: "agent", thinkingLevel: "off", allowSubagents: false, taskProgressEnabled: false,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1",
      apiStyle, apiKey: "PRIVATE KEY", supportsReasoning: reasoning, supportedThinkingLevels: ["off"],
      ...(nativeTools ? { modelConfig: { ...genericModelConfig("fixture", "http://offline.invalid/v1"),
        compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } } } : {}),
      ...(reminderTransition ? { modelConfig: { ...genericModelConfig("fixture", "http://offline.invalid/v1"), reasoning, contextWindow: 156_000 } } : {}),
    },
    pluginTools: [{ name: "plugin_fixture_inspect", description: "Inspect synthetic evidence. ".repeat(pressureTransition ? 200 : 1), parameters: { type: "object", properties: {} } }],
    projectPath: "/synthetic-fixture",
    projectInstructions: { entries: [{ source: "AGENTS.md", content: projectRule }] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { async call<T>(method: string, params?: unknown): Promise<T> {
      let result: unknown = {};
      if (method === "memory.settings.get") result = { active: false };
      if (method === "project.instructions.resolve") result = { entries: [{ source: "AGENTS.md", content: projectRule }] };
      if (method === "tools.execute") { executions.push(params); result = { ok: true, content: "PRIVATE EVIDENCE".repeat(pressureTransition ? 500 : 1) }; }
      return result as T;
    } },
    onEvent: ({ event }) => { if (event.type === "error") errors.push(event.error); },
  });
  try {
    await runtime.prompt("PRIVATE PROMPT: discover and run the synthetic inspection.");
    expect(errors).toEqual([]);
    expect(executions).toEqual([expect.objectContaining({ toolName: "plugin_fixture_inspect" })]);
    expect(requests).toHaveLength(3);
    const diagnostics = logs.filter(line => line.startsWith("[agent-runtime] request-prefix "))
      .map(line => JSON.parse(line.slice(line.indexOf("{"))));
    expect(JSON.stringify(diagnostics)).not.toMatch(/PRIVATE|plugin_fixture|offline.invalid|private-session/);
    const sent = diagnostics.filter(record => record.kind === "request");
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({ comparison: null, inspected: true });
    expect(sent[1]).toMatchObject({ inspected: true, state: { activeTools: 1 } });
    expect(diagnostics.filter(record => record.kind === "usage")).toEqual([1, 2, 3].map(request =>
      expect.objectContaining({ request, input: reminderTransition ? 119_620 : pressureTransition ? (request <= 2 ? 64_900 : 79_900) : 20,
        cacheRead: 100, output: 5 })));
    // Record the actual wire boundary, including any adapter-native declarations.
    for (let i = 1; i < requests.length; i++) {
      const before = requests[i - 1].messages ?? requests[i - 1].input ?? [];
      const after = requests[i].messages ?? requests[i].input ?? [];
      const shared = before.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(after[index]));
      expect(sent[i].comparison.sharedMessages).toBe(shared < 0 ? before.length : shared);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(sent[i].comparison.toolsChanged).toBe(!nativeTools && i === 1);
      expect(sent[i].comparison.systemChanged).toBe((nativeTools || reminderTransition) && i === 1);
    }
    const fields = diagnostics.filter(record => record.kind === "request-fields");
    expect(fields).toHaveLength(2);
    expect(fields.every(record => record.systems.historicalChanged === false)).toBe(true);
    expect(fields[1].changed).toEqual([]);
    if (reminderTransition) {
      expect(JSON.stringify(requests[1].input)).toContain('<context_budget>');
      expect(JSON.stringify(requests[2].input)).toContain('<context_budget>');
    }
    runtime.setTaskProgressEnabled(true);
    await runtime.prompt("Continue the synthetic inspection report.");
    expect(requests).toHaveLength(4);
    if (nativeTools || pressureTransition) {
      const before = requests[2].input ?? [];
      expect(requests[3].input?.slice(0, before.length)).toEqual(before);
      expect(JSON.stringify(requests[3].input?.slice(before.length))).toContain("<task-progress-guidance>");
    }
    if (nativeTools) {
      const items = requests[1].input as { type?: string }[];
      const result = items.findIndex(item => item.type === "function_call_output");
      expect(items.findIndex((item, index) => index > result && item.type === "additional_tools")).toBeGreaterThan(result);
    }
  } finally { await runtime.dispose(); }
});
