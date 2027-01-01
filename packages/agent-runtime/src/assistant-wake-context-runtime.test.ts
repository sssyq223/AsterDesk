import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopAgentRuntime, type PluginToolDef } from "./runtime.js";
import type { AssistantWakeDecisionContext } from "./assistant-wake-context.js";

const edge = vi.hoisted(() => ({
  receive: undefined as undefined | ((line: string) => Promise<void>), host: vi.fn(),
}));
vi.mock("./memory-diagnostics.js", () => ({ startMemoryDiagnostics: () => () => {} }));
vi.mock("./native-pi-session.js", () => ({ NATIVE_PI_SESSION_PREFIX: "native-pi:", nativePiService: () => { throw Error("Unexpected native session"); } }));
vi.mock("@asterdesk/shared", async original => ({ ...await original<typeof import("@asterdesk/shared")>(),
  readNdjsonLines: (_input: unknown, receive: (line: string) => Promise<void>) => { edge.receive = receive; } }));
vi.mock("./parent-host-proxy.js", () => ({ ParentHostProxy: class {
  handleParentMessage() { return false; }
  forSession() { return { call: edge.host }; }
} }));

// Load the actual Main-owned declaration without a cross-package TS source import.
const schemaSource = await readFile(new URL("../../../apps/desktop/electron/main/runtime/assistant-tools.ts", import.meta.url), "utf8");
const { assistantTools } = await import(`data:text/javascript;base64,${Buffer.from(schemaSource).toString("base64")}`) as { assistantTools: PluginToolDef[] };
type WireMessage = { role?: string; content?: string | { text?: string }[] };
type WireTool = { function?: WireTool; name?: string; parameters?: { additionalProperties?: boolean; properties?: Record<string, unknown> } };
type WireRequest = { messages?: WireMessage[]; input?: WireMessage[]; tools?: WireTool[] };
type ToolCall = { name: string; args: Record<string, unknown> };
const snapshot: AssistantWakeDecisionContext = {
  sessionId: "wake-context-fixture", observedAt: "2027-01-01T12:00:00Z", enabled: true,
  paused: false, waiting: false, silentCount: 0, remainingAutomaticRuns: 4, timeZone: "UTC", pending: null,
};
const legacyPromise = "The wake is scheduled for 13:00. Historical receipt: wake-registered-fixture.";
function instructions(request: WireRequest): string {
  return (request.messages ?? request.input ?? []).filter(row => ["system", "developer"].includes(row.role ?? ""))
    .map(row => typeof row.content === "string" ? row.content : (row.content ?? []).map(block => block.text ?? "").join("\n")).join("\n\n");
}
function currentContext(request: WireRequest): string {
  const text = instructions(request);
  return text.slice(text.lastIndexOf("# Scheduled wake decision context")).split("# Current device time")[0];
}
function response(api: string, index: number, call?: ToolCall): string {
  if (api === "chat_completions") {
    const delta = call ? { tool_calls: [{ index: 0, id: `call-${index}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: "Noted the current request." };
    return `data: ${JSON.stringify({ id: `reply-${index}`, model: "fixture", choices: [{ index: 0, delta,
      finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } })}\n\ndata: [DONE]\n\n`;
  }
  const item = call ? { type: "function_call", id: `fc-${index}`, call_id: `call-${index}`,
    name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
    : { type: "message", id: `msg-${index}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Noted the current request.", annotations: [] }] };
  return [
    { type: "response.created", response: { id: `resp-${index}`, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `resp-${index}`, status: "completed", output: [item],
      usage: { input_tokens: 200, output_tokens: 10, total_tokens: 210 } } },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
let exits: NodeJS.ExitListener[];
let rejections: NodeJS.UnhandledRejectionListener[];
let stdinEnds: ReturnType<typeof process.stdin.listeners>;
let frames: { id?: string; error?: unknown; params?: { event?: { type?: string; error?: unknown } } }[];
beforeEach(async () => {
  exits = process.listeners("exit"); rejections = process.listeners("unhandledRejection"); stdinEnds = process.stdin.listeners("end");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(snapshot.observedAt));
  frames = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { frames.push(JSON.parse(String(chunk))); return true; });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  edge.host.mockReset().mockImplementation(async (method: string) => {
    if (method === "session.getContext") return { session: { messages: [
      { id: "old-owner", role: "user", content: "Check on the desk later.", createdAt: "2027-01-01T10:00:00Z" },
      { id: "old-promise", role: "assistant", content: legacyPromise, createdAt: "2027-01-01T10:01:00Z" },
    ] } };
    if (method === "memory.settings.get") return { active: true };
    if (method === "tools.execute") return { ok: true, content: { receipt: "authorized-action-fixture" } };
    return {};
  });
  await import("./sidecar.js");
});
afterEach(async () => {
  if (edge.receive) await edge.receive(JSON.stringify({ id: "dispose", method: "agent.disposeSession", params: { sessionId: snapshot.sessionId } }));
  for (const listener of process.listeners("exit")) if (!exits.includes(listener)) process.removeListener("exit", listener);
  for (const listener of process.listeners("unhandledRejection")) if (!rejections.includes(listener)) process.removeListener("unhandledRejection", listener);
  for (const listener of process.stdin.listeners("end")) if (!stdinEnds.includes(listener)) process.stdin.removeListener("end", listener as () => void);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it.each(["chat_completions", "responses"])("keeps ordinary reminder/memory/execute paths without self-wake schemas through %s offline", async apiStyle => {
  const requests: WireRequest[] = [];
  let nextCall: ToolCall | undefined;
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toMatch(/^http:\/\/offline.invalid\//);
    requests.push(JSON.parse(String(init?.body)) as WireRequest);
    if (requests.length > 16) throw Error("Unexpected provider request");
    const call = nextCall; nextCall = undefined;
    return new Response(response(apiStyle, requests.length, call), { headers: { "content-type": "text/event-stream" } });
  });
  const prompt = vi.spyOn(DesktopAgentRuntime.prototype, "prompt");
  async function turn(context: unknown, text: string, call?: ToolCall) {
    nextCall = call;
    await edge.receive!(JSON.stringify({ id: `turn-${requests.length}`, method: "agent.prompt", params: {
      sessionId: snapshot.sessionId, mode: "agent", content: text, thinkingLevel: "off", allowSubagents: false,
      assistantCoordinator: true, assistantTimeAwareness: true, assistantWakeContext: context,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1", apiStyle,
        apiKey: "fixture-only", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      pluginTools: assistantTools,
    } }));
    await prompt.mock.results.at(-1)?.value;
    expect(frames.filter(frame => frame.error || frame.params?.event?.type === "error")).toEqual([]);
    return requests.at(-1)!;
  }
  await turn(snapshot, "桌面整理到一半了，歇一会儿，我很容易半途而废。");
  expect(requests).toHaveLength(1);
  expect(edge.host.mock.calls.filter(([method]) => method === "tools.execute")).toEqual([]);
  const declarations = requests[0].tools?.map(tool => tool.function ?? tool) ?? [];
  const proposal = declarations.find(tool => tool.name === "AssistantProposeTask");
  expect(proposal?.parameters?.additionalProperties).toBe(false);
  expect(proposal?.parameters?.properties).toBeDefined();
  for (const name of ["mode", "wakeAction", "prompt", "nextWake"]) expect(proposal?.parameters?.properties).not.toHaveProperty(name);
  for (const name of ["sessionId", "projectPath", "title", "message", "objective", "acceptance", "startAt", "recurrence", "model", "thinkingLevel", "reportAt"])
    expect(proposal?.parameters?.properties).toHaveProperty(name);
  for (const name of ["AssistantReminder", "memory_save", "memory_get"]) expect(declarations.map(tool => tool.name)).toContain(name);
  expect(instructions(requests[0])).not.toMatch(/mode=["']wake|wakeAction|nextWake|BEFORE the final reply/);
  expect(instructions(requests[0]).indexOf("# Scheduled wake decision context")).toBeLessThan(instructions(requests[0]).indexOf("# Current device time"));
  const later = { ...snapshot, observedAt: "2027-01-01T12:01:00Z" };
  for (const context of [
    { ...later, paused: true }, { ...later, enabled: false }, later, undefined,
    { ...later, pending: { title: "Legacy", startAt: "2027-01-01T13:00:00Z", prompt: "Old follow-up" } },
    { ...later, sessionId: "wrong" }, { ...later, waiting: true, silentCount: 2, remainingAutomaticRuns: 0 },
  ]) {
    const request = await turn(context, "现在回来了，已经全部整理完，不用再跟进。");
    const section = currentContext(request);
    expect(JSON.stringify(request)).toContain(legacyPromise);
    for (const rule of ["supersedes all previous-turn snapshots, tool receipts and assistant promises",
      "The program schedules idle checks", "Never promise appointments or future contact",
      "Never substitute memory, a passive reminder or a worker", "current owner explicitly requests a fixed alert"])
      expect(section).toContain(rule);
    if (!context || context.sessionId === "wrong") {
      expect(section).toContain("unavailable");
      expect(section).not.toContain("Snapshot JSON:");
    } else {
      expect(section).toContain(JSON.stringify(context));
      expect(section).not.toContain(snapshot.observedAt);
      const state = !context.enabled ? "off" : context.paused ? "manually paused" : "enabled";
      expect(section).toContain(`Current wake status: ${state}. Waiting for owner: ${context.waiting ? "yes" : "no"}.`);
    }
  }
  const calls: ToolCall[] = [
    { name: "AssistantReminder", args: { action: "create", ownerRequest: "21点提醒我提交报销", text: "提交报销", dueAt: "2027-01-01T21:00:00Z" } },
    { name: "memory_save", args: { scope: "global", kind: "preference", title: "Language", content: "I prefer English." } },
    { name: "AssistantProposeTask", args: { title: "Continue review", sessionId: "authorized-worker", startAt: "2027-01-01T13:00:00Z", message: "Continue the approved review." } },
  ];
  for (const [index, call] of calls.entries()) {
    const request = await turn({ ...later, paused: true }, ["21点提醒我提交报销", "Remember my preference: I prefer English.", "At 13:00 send the approved review worker: Continue the approved review."][index]!, call);
    expect(JSON.stringify(request)).toContain("authorized-action-fixture");
  }
  expect(edge.host.mock.calls.filter(([method]) => method === "tools.execute")).toMatchObject(calls.map(call => ["tools.execute", { toolName: call.name, args: call.args }]));
  expect(edge.host.mock.calls.filter(([method]) => method === "session.getContext")).toHaveLength(1);
  expect(prompt.mock.instances.every(instance => instance === prompt.mock.instances[0])).toBe(true);
  expect(requests).toHaveLength(14);
});

it("consumes snapshots once per owner turn and never installs them on ordinary agents", async () => {
  edge.host.mockImplementation(async (method: string) => method === "memory.settings.get" ? { active: false } : {});
  const requests: WireRequest[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)) as WireRequest);
    return new Response(response("chat_completions", requests.length), { headers: { "content-type": "text/event-stream" } });
  });
  for (const assistantCoordinator of [true, false]) {
    const runtime = new DesktopAgentRuntime({
      sessionId: snapshot.sessionId, mode: "agent", thinkingLevel: "off", allowSubagents: false,
      assistantCoordinator, assistantWakeContext: snapshot,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1",
        apiStyle: "chat_completions", apiKey: "fixture-only", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      host: { call: edge.host }, onEvent: () => {},
    });
    try {
      await runtime.prompt("Started sorting the desk, taking a break.");
      await runtime.prompt("Finished.");
      if (assistantCoordinator) {
        expect(currentContext(requests.at(-2)!)).toContain('"enabled":true');
        expect(currentContext(requests.at(-1)!)).toContain("unavailable");
        expect(instructions(requests.at(-2)!)).toContain("The program schedules idle checks");
        expect(requests.at(-2)!.tools?.map(tool => (tool.function ?? tool).name)).not.toContain("memory_save");
      } else {
        for (const request of requests.slice(-2)) {
          expect(instructions(request)).not.toContain("# Scheduled wake decision context");
          expect(instructions(request)).not.toContain(snapshot.observedAt);
        }
      }
    } finally { await runtime.dispose(); }
  }
});
