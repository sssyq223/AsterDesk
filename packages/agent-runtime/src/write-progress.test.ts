import { toolArguments } from "./agent-messages.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, parseStreamingJson, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentEvent } from "@asterdesk/shared";
import { usageToPi } from "./agent-messages.js";
import { DesktopAgentRuntime } from "./runtime.js";
import { WriteProgress } from "./write-progress.js";

function message(content: AssistantMessage["content"]): AssistantMessage {
  return { role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
    timestamp: 1, usage: usageToPi(undefined), stopReason: "toolUse", content };
}

function delta(name: string, args: Record<string, unknown>, contentIndex = 0, id = "call", chunk = "") {
  const partial = message([]);
  partial.content[contentIndex] = { type: "toolCall", id, name, arguments: toolArguments(args) };
  return { type: "toolcall_delta" as const, contentIndex, partial, delta: chunk };
}

describe("decoded tool argument progress", () => {
  it("samples 5,001 streamed lines at most once every 200ms without serializing arguments", () => {
    const progress = new WriteProgress("local");
    const events = [];
    const body = "sensitive\n".repeat(5001);
    for (let tick = 0; tick <= 5000; tick++) {
      const event = delta("Write", { path: "file.ts", content: body.slice(0, (tick + 1) * 10) });
      const block = event.partial.content[0];
      if (block.type !== "toolCall") throw new Error("Expected a tool call");
      Object.defineProperty(block.arguments, "toJSON", {
        value() { throw new Error("arguments must not cross the progress boundary"); },
      });
      const result = progress.update(event, tick);
      if (result) events.push(result);
    }
    expect(events).toEqual(Array.from({ length: 26 }, (_, i) => ({
      type: "write_progress", messageId: "local", toolCallId: "call", toolName: "Write", path: "file.ts", lines: 1 + i * 200,
    })));
  });

  it("handles JSON escapes split at every byte, CRLF, a literal backslash-n and a trailing newline", () => {
    const progress = new WriteProgress("local");
    const raw = String.raw`{"file_path":"dir\\file","content":"\"a\\n\r\n\u000a++\nb\n"}`;
    const counts = [];
    for (let i = 1; i <= raw.length; i++) {
      const result = progress.update(delta("Write", parseStreamingJson(raw.slice(0, i)), 0, "call", raw[i - 1]), i * 200);
      if (result) {
        expect(result.path).toBe("dir\\file");
        counts.push(result.lines);
      }
    }
    expect(counts).toEqual([1, 2, 3, 4]);
  });

  it("counts only Edit + rows, isolates interleaved calls and resets a reused slot", () => {
    const progress = new WriteProgress("local");
    const ops = "CUT 1.=1\nPUT >1:\r\n+body\n+\nPUT >2 @register\n";
    expect(progress.update(delta("Edit", { ops }), 0)?.lines).toBe(2);
    const sibling = delta("Write", { content: "one" }, 1, "second");
    expect(progress.update(sibling, 199)).toBeUndefined();
    expect(progress.update(sibling, 200)?.lines).toBe(1);
    expect(progress.update(delta("Edit", { ops: ops + "PUT >$:\n++more\nMV file" }), 400)?.lines).toBe(3);
    expect(progress.update({ type: "toolcall_start", partial: message([]), contentIndex: 0 }, 401)).toBeUndefined();
    expect(progress.update(delta("Edit", { ops: "PUT <1:\n+new" }), 600)?.lines).toBe(1);
  });

  it("finishes each PatchEdit body once and ignores expectedText, deletes and unrelated fields", () => {
    const progress = new WriteProgress("local");
    const first = { operation: "replace", expectedText: "old\n".repeat(1000) };
    const patch = (...changes: unknown[]) => delta("PatchEdit", { changes, content: "not a change" });
    expect(progress.update(patch(first), 0)).toBeUndefined();
    expect(progress.update(patch({ ...first, content: "a" }), 1)?.lines).toBe(1);
    const replace = { ...first, content: "a\nb\n" };
    const remove = { operation: "delete", expectedText: "+not\n+added" };
    expect(progress.update(patch(replace, remove, { operation: "insert", content: "x" }), 201)?.lines).toBe(3);
    expect(progress.update(patch(replace, remove, { operation: "insert", content: "x\ny" }), 401)?.lines).toBe(4);
  });

  it("omits unsafe or oversized paths and ignores non-writes and empty bodies", () => {
    const progress = new WriteProgress("local");
    expect(progress.update(delta("Bash", { content: "other" }), 0)).toBeUndefined();
    expect(progress.update(delta("Write", { content: "" }), 0)).toBeUndefined();
    expect(progress.update(delta("Edit", { ops: "CUT 1.=1\nREM" }), 0)).toBeUndefined();
    for (const path of ["a\nb", "a".repeat(257), "a\u202eb", 123]) {
      expect(new WriteProgress("local").update(delta("Write", { path, content: "secret" }), 0))
        .toEqual({ type: "write_progress", messageId: "local", toolCallId: "call", toolName: "Write", lines: 1 });
    }
  });

  it("extracts paths from all supported path argument aliases", () => {
    for (const key of ["path", "file_path", "filepath", "filePath", "filename", "fileName", "file"]) {
      expect(new WriteProgress("local").update(delta("Write", { [key]: "src/demo.html", content: "<h1>hi</h1>" }), 0))
        .toEqual({
          type: "write_progress",
          messageId: "local",
          toolCallId: "call",
          toolName: "Write",
          path: "src/demo.html",
          lines: 1,
        });
    }
  });
});

const runtimes: DesktopAgentRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  vi.restoreAllMocks();
});

function fixture() {
  const events: AgentEvent[] = [];
  const runtime = new DesktopAgentRuntime({
    sessionId: "progress", mode: "agent", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "https://fixture.invalid/v1",
      apiKey: "fixture", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string) => (method === "tools.execute" ? { ok: true, content: "saved" } : undefined) as T },
    onEvent: ({ event }) => events.push(event),
  });
  runtimes.push(runtime);
  const provider = vi.spyOn(runtime["models"], "streamSimple").mockImplementation(() => { throw new Error("Unexpected request"); });
  return { runtime, events, provider };
}

function writing(content: string) {
  const stream = createAssistantMessageEventStream();
  const args = { path: "file.ts", content };
  const update = delta("Write", args, 0, "call", JSON.stringify(args));
  stream.push({ type: "start", partial: message([]) });
  stream.push({ type: "toolcall_start", partial: delta("Write", {}).partial, contentIndex: 0 });
  stream.push(update);
  return { stream, partial: update.partial };
}

describe("main assistant progress through pi and the runtime event sink", () => {
  it("restarts on a failed generation even when retry keeps the UI id, before normal execution", async () => {
    const { runtime, events, provider } = fixture();
    const failed = writing("old\nold\nold");
    failed.stream.push({ type: "error", reason: "error", error: { ...message([]), stopReason: "error", errorMessage: "terminated" } });
    const { stream, partial } = writing("new");
    const toolCall = partial.content[0];
    if (toolCall.type !== "toolCall") throw new Error("Missing fixture tool");
    stream.push({ type: "toolcall_end", contentIndex: 0, partial, toolCall });
    stream.push({ type: "done", reason: "toolUse", message: partial });
    const answer = createAssistantMessageEventStream();
    answer.push({ type: "done", reason: "stop", message: { ...message([{ type: "text", text: "saved" }]), stopReason: "stop" } });
    provider.mockReturnValueOnce(failed.stream).mockReturnValueOnce(stream).mockReturnValueOnce(answer);
    const prompt = runtime.prompt("Write file", undefined, "turn");
    await vi.waitFor(() => expect(runtime.getStatus().activity?.phase).toBe("retrying"));
    runtime.retryNow();
    await prompt;
    await runtime.waitForSettlement();
    const start = events.find(event => event.type === "message_start");
    const progress = events.filter(event => event.type === "write_progress");
    const execution = events.find(event => event.type === "tool_start");
    expect(execution?.toolCallId).toBeTruthy();
    expect(progress).toEqual([3, 1].map((lines, index) => ({
      type: "write_progress", toolName: "Write", toolCallId: index ? execution?.toolCallId : "call",
      messageId: start?.message.id, path: "file.ts", lines,
    })));
    const end = events.findIndex(event => event.type === "message_end");
    expect(events.indexOf(progress[1])).toBeLessThan(end);
    expect(end).toBeLessThan(events.findIndex(event => event.type === "tool_start"));
    expect(events).toContainEqual(expect.objectContaining({ type: "tool_start", args: { path: "file.ts", content: "new" } }));
  });

  it("stops on cancellation even if the provider sends a late delta", async () => {
    const { runtime, events, provider } = fixture();
    const { stream } = writing("a");
    provider.mockReturnValueOnce(stream);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const prompt = runtime.prompt("Write file", undefined, "turn");
    await vi.waitFor(() => expect(events.some(event => event.type === "write_progress")).toBe(true));
    const abort = runtime.abort();
    clock.mockReturnValue(500);
    stream.push(delta("Write", { content: "a\nb" }));
    stream.push({ type: "error", reason: "aborted", error: { ...message([]), stopReason: "aborted" } });
    await Promise.all([abort, prompt]);
    await runtime.waitForSettlement();
    expect(events.filter(event => event.type === "write_progress")).toHaveLength(1);
    expect(events.some(event => event.type === "tool_start")).toBe(false);
  });
});
