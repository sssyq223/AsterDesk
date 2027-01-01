import { afterEach, expect, it, vi } from "vitest";
import { ASSISTANT_COORDINATOR_PROMPT, assistantTimePrompt } from "./assistant-prompt.js";
import { DesktopAgentRuntime } from "./runtime.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type WireMessage = { role?: string; content?: string | { text?: string }[] };
type WireRequest = { messages?: WireMessage[]; input?: WireMessage[]; tools?: unknown[] };

function systemText(request: WireRequest): string {
  return (request.messages ?? request.input ?? [])
    .filter(message => message.role === "system" || message.role === "developer")
    .map(message => typeof message.content === "string" ? message.content
      : (message.content ?? []).map(block => block.text ?? "").join("\n"))
    .join("\n\n");
}

function reply(apiStyle: string, round: number): string {
  if (apiStyle === "chat_completions") {
    return `data: ${JSON.stringify({ id: `reply-${round}`, model: "fixture", choices: [{
      index: 0, delta: { content: "Ready for the next instruction." }, finish_reason: "stop",
    }], usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 } })}\n\ndata: [DONE]\n\n`;
  }
  const item = { type: "message", id: `msg-${round}`, role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Ready for the next instruction.", annotations: [] }] };
  return [
    { type: "response.created", response: { id: `resp-${round}`, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `resp-${round}`, status: "completed", output: [item],
      usage: { input_tokens: 120, output_tokens: 5, total_tokens: 125 } } },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

it.each([
  ["chat_completions", true, true],
  ["responses", true, true],
  ["responses", true, false],
  ["responses", false, true],
] as const)("keeps static instructions before the optional clock on %s (assistant: %s, awareness: %s)",
  async (apiStyle, assistantCoordinator, assistantTimeAwareness) => {
    const firstTime = new Date("2026-12-14T01:00:00.000Z");
    const secondTime = new Date("2026-12-15T02:03:04.567Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(firstTime);
    const requests: WireRequest[] = [];
    const errors: unknown[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toMatch(/^http:\/\/offline.invalid\//);
      if (typeof init?.body !== "string") throw new Error("Expected fixture JSON");
      requests.push(JSON.parse(init.body) as WireRequest);
      if (requests.length > 2) throw new Error("Unexpected provider request");
      return new Response(reply(apiStyle, requests.length), { headers: { "content-type": "text/event-stream" } });
    });
    const projectRule = "Keep synthetic project evidence intact. ".repeat(100);
    const projectMemory = "Synthetic project memory remains unchanged. ".repeat(100);
    const instructions = { entries: [{ source: "AGENTS.md", content: projectRule }] };
    const runtime = new DesktopAgentRuntime({
      sessionId: "clock-prefix-fixture", mode: "agent", thinkingLevel: "off", allowSubagents: false,
      taskProgressEnabled: false, assistantCoordinator, assistantTimeAwareness,
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1",
        apiStyle, apiKey: "fixture-only", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      projectPath: "/synthetic-clock-fixture", projectInstructions: instructions, projectMemory,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { async call<T>(method: string): Promise<T> {
        let result: unknown = {};
        if (method === "memory.settings.get") result = { active: false };
        if (method === "project.instructions.resolve") result = instructions;
        return result as T;
      } },
      onEvent: ({ event }) => { if (event.type === "error") errors.push(event.error); },
    });
    try {
      await runtime.prompt("我准备整理桌面，主要是把文件分类、清掉杂物。");
      vi.setSystemTime(secondTime);
      await runtime.prompt("已经全部整理完了，不需要再问进展。");
      expect(errors).toEqual([]);
      expect(requests).toHaveLength(2);
      expect(requests[1].tools).toEqual(requests[0].tools);
      const first = systemText(requests[0]);
      const second = systemText(requests[1]);
      expect(first).toContain(projectRule.trim());
      expect(first).toContain(projectMemory.trim());
      if (assistantCoordinator) {
        expect(first).toContain(ASSISTANT_COORDINATOR_PROMPT);
        expect(second).toContain("An explicit scheduling request is not required");
        expect(second).toContain("A plain plan is discretionary");
        expect(second).toContain("only after native paid opt-in and while not paused");
      } else {
        expect(first).not.toContain("An explicit scheduling request is not required");
        expect(second).not.toContain("A plain plan is discretionary");
      }
      if (assistantCoordinator && assistantTimeAwareness) {
        const firstClock = assistantTimePrompt(firstTime);
        expect(first.endsWith(firstClock)).toBe(true);
        const stablePrefix = first.slice(0, -firstClock.length);
        expect(stablePrefix).toContain(projectRule.trim());
        expect(stablePrefix).toContain(projectMemory.trim());
        if (apiStyle === "responses") {
          const previous = requests[0].input ?? [];
          expect(requests[1].input?.slice(0, previous.length)).toEqual(previous);
          const updates = systemText({ input: requests[1].input?.slice(previous.length) });
          expect(updates).toContain('Updated system prompt section "asterdesk.prompt.time":');
          expect(updates.endsWith(assistantTimePrompt(secondTime))).toBe(true);
          expect(updates.split("# Current device time")).toHaveLength(2);
          expect(updates).not.toContain(assistantTimePrompt(firstTime));
        } else {
          expect(second).toBe(stablePrefix + assistantTimePrompt(secondTime));
          expect(second.split("# Current device time")).toHaveLength(2);
        }
      } else {
        expect(first).not.toContain("# Current device time");
        expect(second).toBe(first);
      }
    } finally { await runtime.dispose(); }
  });
