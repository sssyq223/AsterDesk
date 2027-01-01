import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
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

type WireMessage = { role?: string; content?: string | { text?: string }[] };
type WireRequest = { messages?: WireMessage[]; input?: WireMessage[]; tools?: { function?: { name?: string }; name?: string }[] };
const snapshot: AssistantWakeDecisionContext = {
  sessionId: "wake-context-fixture", observedAt: "2027-01-01T12:00:00Z", enabled: true,
  paused: false, waiting: false, silentCount: 0, remainingAutomaticRuns: 4, timeZone: "UTC", pending: null,
};
const wake = { mode: "wake", title: "Desk progress", startAt: "2027-01-01T13:00:00Z",
  prompt: "Use latest context; stay silent if resolved." };
const pending = { title: wake.title, startAt: wake.startAt, prompt: wake.prompt };
function instructions(request: WireRequest): string {
  return (request.messages ?? request.input ?? []).filter(row => ["system", "developer"].includes(row.role ?? ""))
    .map(row => typeof row.content === "string" ? row.content : (row.content ?? []).map(block => block.text ?? "").join("\n")).join("\n\n");
}
function currentContext(request: WireRequest): string {
  const text = instructions(request);
  return text.slice(text.lastIndexOf("# Scheduled wake decision context")).split("# Current device time")[0];
}
function response(api: string, index: number, callTool: boolean): string {
  if (api === "chat_completions") {
    const delta = callTool ? { tool_calls: [{ index: 0, id: "schedule-desk", type: "function",
      function: { name: "AssistantProposeTask", arguments: JSON.stringify(wake) } }] } : { content: index === 2 ? "The wake is scheduled for 13:00." : "Noted the current progress." };
    return `data: ${JSON.stringify({ id: `reply-${index}`, model: "fixture", choices: [{ index: 0, delta,
      finish_reason: callTool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } })}\n\ndata: [DONE]\n\n`;
  }
  const item = callTool ? { type: "function_call", id: "fc-schedule", call_id: "schedule-desk",
    name: "AssistantProposeTask", arguments: JSON.stringify(wake), status: "completed" }
    : { type: "message", id: `msg-${index}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: index === 2 ? "The wake is scheduled for 13:00." : "Noted the current progress.", annotations: [] }] };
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
    if (method === "session.getContext") return { session: { messages: [] } };
    if (method === "memory.settings.get") return { active: false };
    if (method === "tools.execute") return { ok: true, content: { receipt: "wake-registered-fixture", pending } };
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

it.each(["chat_completions", "responses"])("refreshes reused assistant snapshots and executes the same-turn wake path through %s offline", async apiStyle => {
  const requests: WireRequest[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toMatch(/^http:\/\/offline.invalid\//);
    requests.push(JSON.parse(String(init?.body)) as WireRequest);
    if (requests.length > 10) throw Error("Unexpected provider request");
    return new Response(response(apiStyle, requests.length, requests.length === 1), { headers: { "content-type": "text/event-stream" } });
  });
  const prompt = vi.spyOn(DesktopAgentRuntime.prototype, "prompt");
  async function turn(context: unknown, text: string) {
    await edge.receive!(JSON.stringify({ id: `turn-${requests.length}`, method: "agent.prompt", params: {
      sessionId: snapshot.sessionId, mode: "agent", content: text, thinkingLevel: "off", allowSubagents: false,
      assistantCoordinator: true, assistantTimeAwareness: true, assistantWakeContext: context,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1", apiStyle,
        apiKey: "fixture-only", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      pluginTools: [{ name: "AssistantProposeTask", description: "Register wake", parameters: { type: "object", properties: {
        mode: { type: "string" }, title: { type: "string" }, startAt: { type: "string" }, prompt: { type: "string" },
      }, required: ["mode", "title", "startAt", "prompt"] } }],
    } }));
    await prompt.mock.results.at(-1)?.value;
    expect(frames.filter(frame => frame.error || frame.params?.event?.type === "error")).toEqual([]);
    return requests.at(-1)!;
  }
  await turn(snapshot, "桌面整理到一半了，歇一会儿，我很容易半途而废。");
  expect(requests).toHaveLength(2);
  expect(currentContext(requests[0])).toContain('"enabled":true');
  expect(instructions(requests[0])).toContain("BEFORE the final reply");
  expect(instructions(requests[0]).indexOf("# Scheduled wake decision context")).toBeLessThan(instructions(requests[0]).indexOf("# Current device time"));
  expect(edge.host.mock.calls.filter(([method]) => method === "tools.execute")).toMatchObject([
    ["tools.execute", { toolName: "AssistantProposeTask", args: wake }],
  ]);
  expect(JSON.stringify(requests[1])).toContain("wake-registered-fixture");
  expect(currentContext(requests[1])).toContain('"pending":null'); // A later successful receipt updates this turn's pre-input snapshot.
  expect(currentContext(requests[1])).toContain("Only a successful wake tool receipt produced later in THIS owner turn may update it");
  expect(currentContext(requests[1])).toContain("unless a new wake is registered successfully later in this owner turn");
  const later = { ...snapshot, observedAt: "2027-01-01T12:01:00Z" };
  for (const context of [
    { ...later, paused: true }, { ...later, enabled: false }, later, undefined,
    { ...later, pending }, { ...later, sessionId: "wrong" }, { ...later, waiting: true, silentCount: 2, remainingAutomaticRuns: 0 },
  ]) {
    const request = await turn(context, "现在回来了，事情还没做完，又想刷视频。");
    const section = currentContext(request);
    // Keep the conflicting successful receipt AND promise in history: no history clearing masks this regression.
    expect(JSON.stringify(request)).toContain("wake-registered-fixture");
    expect(JSON.stringify(request)).toContain("The wake is scheduled for 13:00.");
    expect(section).toContain("supersedes all previous-turn snapshots, tool receipts and assistant promises");
    if (!context || context.sessionId === "wrong") {
      expect(section).toContain("unavailable");
      expect(section).toContain("Do not claim a historical wake is still scheduled or promise future contact");
      expect(section).not.toContain("Snapshot JSON:");
    } else {
      expect(section).toContain(JSON.stringify(context));
      expect(section).not.toContain(snapshot.observedAt);
      const state = !context.enabled ? "off" : context.paused ? "manually paused" : "enabled";
      expect(section).toContain(`Current wake status: ${state}. Pending wake: ${context.pending ? "recorded" : "none"}.`);
      if (!context.enabled || context.paused) expect(section).toContain("Do not claim any appointment is active or promise a scheduled check-in");
      if (!context.pending) expect(section).toContain("Do not claim an old appointment is still pending or promise future contact");
      else expect(section).toContain("A pending wake is recorded and may be described");
    }
  }
  expect(edge.host.mock.calls.filter(([method]) => method === "tools.execute")).toHaveLength(1);
  expect(edge.host.mock.calls.filter(([method]) => method === "session.getContext")).toHaveLength(1);
  expect(prompt.mock.instances.every(instance => instance === prompt.mock.instances[0])).toBe(true);
  expect(requests).toHaveLength(9);
});

it("consumes snapshots once per owner turn and never installs them on ordinary agents", async () => {
  const requests: WireRequest[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)) as WireRequest);
    return new Response(response("chat_completions", requests.length, false), { headers: { "content-type": "text/event-stream" } });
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
      } else {
        for (const request of requests.slice(-2)) {
          expect(instructions(request)).not.toContain("# Scheduled wake decision context");
          expect(instructions(request)).not.toContain("BEFORE the final reply");
          expect(instructions(request)).not.toContain(snapshot.observedAt);
        }
      }
    } finally { await runtime.dispose(); }
  }
});
