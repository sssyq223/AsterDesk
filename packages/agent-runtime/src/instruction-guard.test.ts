import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { DesktopAgentRuntime, PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS } from "./runtime.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import { DEFAULT_RPC_TIMEOUT_MS } from "@asterdesk/shared";
import { TrustedExtensionRunner } from "./extensions/runner.js";

const rules = { entries: [{ source: "external/AGENTS.md", content: "RED BEFORE WRITE. Keep source unchanged until reviewed." }] };
function installPayloadTransport(models: { streamSimple: NonNullable<Agent["streamFunction"]> }): void {
  let transport = models.streamSimple;
  Object.defineProperty(models, "streamSimple", {
    configurable: true,
    get: () => (model: Parameters<typeof transport>[0], context: Parameters<typeof transport>[1], options: Parameters<typeof transport>[2]) => {
      const outer = createAssistantMessageEventStream();
      void (async () => {
        try {
          await options?.onPayload?.({ messages: context.messages }, model);
          for await (const event of await transport(model, context, { ...options, onPayload: undefined })) outer.push(event);
        } catch (error) {
          const message = await response([], "stop").result();
          outer.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: String(error) } });
        } finally { outer.end(); }
      })();
      return outer;
    },
    set: (next: typeof transport) => { transport = next; },
  });
}

function fixture(failure = false) {
  const call = vi.fn(async (method: string, _params: unknown, _timeoutMs?: number) => {
    if (method === "tools.exec.begin") return { scope: "fixture-scope" };
    if (method === "project.instructions.resolve") {
      if (failure) throw new Error("resolver unavailable");
      return rules;
    }
    return { ok: true, content: "done" };
  });
  let closeHost = (_error: Error) => {};
  const runtime = new DesktopAgentRuntime({
    host: { call: call as never, onClose(handler) { closeHost = handler; return () => { closeHost = () => {}; }; } }, sessionId: "A", mode: "agent", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", modelId: "fixture",
      apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    scratchDir: "/scratch/A", onEvent() {},
  });
  const internal = runtime as unknown as { agent: Agent; toolCatalog: Map<string, AgentTool>;
    models: { streamSimple: NonNullable<Agent["streamFunction"]> } };
  installPayloadTransport(internal.models);
  return { runtime, internal, call, closeHost: () => closeHost(new Error("host closed")) };
}
function response(content: AssistantMessage["content"], stopReason: "stop" | "toolUse") {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: Date.now() };
  stream.push({ type: "done", reason: stopReason, message });
  stream.end();
  return stream;
}

describe("instruction visibility before mutations", () => {
  it("forwards a referenced transcript to the host permission gate without treating it as source instructions", async () => {
    const { runtime, internal, call } = fixture(true);
    const args = { path: "asterdesk://session/source?title=Previous%20task", offset: 0, limit: 8 };
    try {
      await internal.toolCatalog.get("Read")!.execute("reference-read", args);
      expect(call.mock.calls.some(([method]) => method === "project.instructions.resolve")).toBe(false);
      expect(call.mock.calls.filter(([method]) => method === "tools.execute")).toEqual([
        ["tools.execute", expect.objectContaining({ sessionId: "A", toolName: "Read", args })],
      ]);
    } finally { await runtime.dispose(); }
  });

  it("defers a first Write without losing its original arguments or changing execution permission", async () => {
    const { runtime, internal, call } = fixture();
    const args = { path: "/external/repo/new.ts", content: "unchanged exact source" };
    try {
      const result = await internal.toolCatalog.get("Write")!.execute("original-call", args);
      expect(result).toMatchObject({ isError: true, details: { errorCode: "INSTRUCTIONS_REVIEW_REQUIRED" } });
      expect(JSON.stringify(result)).toContain("RED BEFORE WRITE");
      expect(args).toEqual({ path: "/external/repo/new.ts", content: "unchanged exact source" });
      expect(call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); }
  });

  it("fails a mutation closed when the instruction resolver fails", async () => {
    const { runtime, internal, call } = fixture(true);
    try {
      const result = await internal.toolCatalog.get("Write")!.execute("original-call", { path: "/external/repo/new.ts", content: "source" });
      expect(result).toMatchObject({ isError: true, details: { errorCode: "INSTRUCTION_PREFLIGHT_UNAVAILABLE" } });
      expect(call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); }
  });

  it("the real agent loop sees rules before forwarding the unchanged Write exactly once", async () => {
    const { runtime, internal, call } = fixture();
    const args = { path: "/external/repo/new.ts", content: "exact content\n" };
    const prompts: string[] = [];
    internal.models.streamSimple = (_model, context) => {
      prompts.push(getCurrentSystemPrompt(context.messages) ?? "");
      return prompts.length <= 2
        ? response([{ type: "toolCall", id: `write-${prompts.length}`, name: "Write", arguments: args }], "toolUse")
        : response([{ type: "text", text: "done" }], "stop");
    };
    try {
      await runtime.prompt("Write the authorized external source file.");
      expect(prompts[0]).not.toContain("RED BEFORE WRITE");
      expect(prompts[1]).toContain("RED BEFORE WRITE");
      const executed = call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(executed).toHaveLength(1);
      expect(executed[0][1]).toMatchObject({ sessionId: "A", toolCallId: "write-2", toolName: "Write", args });
      expect(internal.agent.state.messages.filter((m) => m.role === "toolResult").at(0)).toMatchObject({ toolCallId: "write-1", isError: true });
    } finally { await runtime.dispose(); }
  });

  it("preserves the authentic rule receipt in the real model request under context pressure", async () => {
    const { runtime, internal, call } = fixture();
    const content = "Review this complete rule chain before editing. ".repeat(80) + "FINAL RULE: retain exact arguments.";
    const args = { path: "/external/repo/pressure.ts", content: "unchanged source" };
    call.mockImplementation(async (method) => method === "project.instructions.resolve"
      ? { entries: [{ source: "external/AGENTS.md", content }] }
      : { ok: true, content: "done" });
    const budgetRuntime = runtime as unknown as { contextBudget(messages: unknown): { tokens: number; hardLimit: number } };
    const contextBudget = budgetRuntime.contextBudget.bind(runtime);
    vi.spyOn(budgetRuntime, "contextBudget").mockImplementation((messages) => {
      const budget = contextBudget(messages);
      return { ...budget, tokens: Math.floor(budget.hardLimit * 0.7) };
    });
    const requests: string[] = [];
    internal.models.streamSimple = (_model, context) => {
      requests.push(JSON.stringify(context));
      return requests.length <= 2
        ? response([{ type: "toolCall", id: "pressure-" + requests.length, name: "Write", arguments: args }], "toolUse")
        : response([{ type: "text", text: "done" }], "stop");
    };
    try {
      await runtime.prompt("Write the authorized external file after reviewing its complete rules.");
      expect(requests[1]).toContain(content);
      expect(requests[1]).toContain("asterdesk-instruction-review:");
      const writes = call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(writes).toHaveLength(1);
      expect(writes[0][1]).toMatchObject({ toolCallId: "pressure-2", toolName: "Write", args });
    } finally { await runtime.dispose(); }
  });

  it("reviews two target chains from tool results without indefinitely deferring sibling writes", async () => {
    const { runtime, internal, call } = fixture();
    call.mockImplementation(async (method: string, params: unknown) => method === "project.instructions.resolve"
      ? { entries: [{ source: "AGENTS.md", content: `Rules for ${(params as { path: string }).path}` }] }
      : { ok: true, content: "done" });
    let requests = 0;
    internal.models.streamSimple = () => {
      requests++;
      return requests <= 2 ? response(["a", "b"].map((name) => ({
        type: "toolCall" as const, id: `${name}-${requests}`, name: "Write",
        arguments: { path: `/external/${name}/file.ts`, content: name },
      })), "toolUse") : response([{ type: "text", text: "done" }], "stop");
    };
    try {
      await runtime.prompt("Write the two authorized files after reviewing both rule chains.");
      expect(call.mock.calls.filter(([method]) => method === "tools.execute")).toHaveLength(2);
    } finally { await runtime.dispose(); }
  });

  it("re-resolves and replays updated rules after manual compaction", async () => {
    const { runtime, internal, call } = fixture();
    let stage: "write" | "summary" = "write";
    let requests = 0;
    internal.models.streamSimple = () => {
      if (stage === "summary") return response([{ type: "text", text: "Task checkpoint: continue authorized file edits." }], "stop");
      requests++;
      return requests % 3 ? response([{ type: "toolCall", id: `write-${requests}`, name: "Write",
        arguments: { path: "/external/repo/file.ts", content: "source" } }], "toolUse")
        : response([{ type: "text", text: "done" }], "stop");
    };
    try {
      await runtime.prompt("Write the authorized file.");
      stage = "summary";
      await runtime.compactManually();
      call.mockImplementation(async (method: string) => method === "project.instructions.resolve"
        ? { entries: [{ source: "external/AGENTS.md", content: "UPDATED RULES AFTER COMPACT" }] }
        : { ok: true, content: "done" });
      stage = "write";
      await runtime.prompt("Continue the authorized edit after compaction.");
      expect(call.mock.calls.filter(([method]) => method === "project.instructions.resolve")).toHaveLength(4);
      expect(call.mock.calls.filter(([method]) => method === "tools.execute")).toHaveLength(2);
    } finally { await runtime.dispose(); }
  });

  it.each(["/external/b/new.ts", "'/external/target dir/new.ts'", '"/external/c/new.ts"'])(
    "reviews both source and destination before an Edit move to %s",
    async (destination) => {
      const { runtime, internal, call } = fixture();
      const target = /^['"]/.test(destination) ? destination.slice(1, -1) : destination;
      const args = { path: "/external/a/file.ts", tag: "ABCD", ops: `PUT 1.=1:\n+changed source\nMV ${destination}` };
      const executedContexts: string[] = [];
      let visible = "";
      let requests = 0;
      call.mockImplementation(async (method: string, params: unknown) => {
        if (method === "project.instructions.resolve") {
          return { entries: [{ source: "AGENTS.md", content: `Rules for ${(params as { path: string }).path}` }] };
        }
        if (method === "tools.execute") executedContexts.push(visible);
        return { ok: true, content: "done" };
      });
      internal.models.streamSimple = (_model, context) => {
        visible = JSON.stringify(context);
        requests++;
        return requests <= 3
          ? response([{ type: "toolCall", id: `move-${requests}`, name: "Edit", arguments: args }], "toolUse")
          : response([{ type: "text", text: "done" }], "stop");
      };
      try {
        await runtime.prompt("Move the authorized file after reviewing both repositories' rules.");
        expect(executedContexts).toHaveLength(1);
        expect(executedContexts[0]).toContain(`Rules for ${args.path}`);
        expect(executedContexts[0]).toContain(`Rules for ${target}`);
        const executed = call.mock.calls.filter(([method]) => method === "tools.execute");
        expect(executed[0][1]).toMatchObject({ toolName: "Edit", args });
      } finally { await runtime.dispose(); }
    },
  );

  it.each([
    ["Bash", { command: "cd '/external/repo'; echo changed" }],
    ["Bash", { command: "git -C '/external/repo' status" }],
    ["Process", { action: "start", command: "Set-Location -LiteralPath '/external/repo'; node server.js" }],
  ])("preflights literal absolute shell targets before %s starts", async (toolName, args) => {
    const { runtime, internal, call } = fixture();
    try {
      const result = await internal.toolCatalog.get(toolName)!.execute("shell-original", args);
      expect(result).toMatchObject({ isError: true, details: { errorCode: "INSTRUCTIONS_REVIEW_REQUIRED" } });
      expect(call.mock.calls[0]).toEqual(["project.instructions.resolve", { sessionId: "A", requestId: expect.any(String), path: "/external/repo" }, PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS]);
      expect(call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); }
  });

  it("does not count an unrelated Read quoting the full chain as reviewed", async () => {
    const { runtime, internal, call } = fixture();
    const args = { path: "/external/repo/new.ts", content: "exact source" };
    const contexts: string[] = [];
    call.mockImplementation(async (method, params) => {
      if (method === "tools.exec.begin") return { scope: "fixture-scope" };
      if (method === "project.instructions.resolve") return (params as { path: string }).path === args.path ? rules : { entries: [] };
      return { ok: true, content: projectInstructionsPrompt(rules) ?? "" };
    });
    internal.models.streamSimple = (_model, context) => {
      contexts.push(JSON.stringify(context));
      const n = contexts.length;
      if (n === 1) return response([{ type: "toolCall", id: "unrelated", name: "exec", arguments: { code: 'text(await tools.Read({path:"/external/quoted.txt"}));' } }], "toolUse");
      if (n <= 3) return response([{ type: "toolCall", id: "write-" + n, name: "Write", arguments: args }], "toolUse");
      return response([{ type: "text", text: "done" }], "stop");
    };
    try {
      await runtime.prompt("Apply the authorized change after actual rule discovery.");
      expect(contexts[1]).toContain(rules.entries[0].content);
      const writes = call.mock.calls.filter(([method, p]) => method === "tools.execute" && (p as { toolName?: string }).toolName === "Write");
      expect(writes).toHaveLength(1);
      expect(writes[0][1]).toMatchObject({ toolCallId: "write-3", args });
      expect(internal.agent.state.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "write-2", isError: true }));
    } finally { await runtime.dispose(); }
  });

  it.each(["approve", "deny", "cancel", "deadline", "silent-host"])("keeps instruction approval bounded past two seconds: %s", async (outcome) => {
    vi.useFakeTimers();
    const { runtime, internal, call } = fixture();
    const args = { path: "/external/repo/new.ts", content: "original content" };
    const controller = new AbortController();
    let complete!: (value: typeof rules) => void;
    let fail!: (error: Error) => void;
    call.mockImplementation((method, _params, timeoutMs) => {
      if (method !== "project.instructions.resolve") return Promise.resolve({ ok: true, content: "done" });
      return new Promise<typeof rules>((resolve, reject) => {
        complete = resolve; fail = reject;
        if (outcome !== "silent-host") setTimeout(() => reject(new Error("parent host proxy timeout: project.instructions.resolve")), timeoutMs);
      });
    });
    let settled = false;
    try {
      const pending = internal.toolCatalog.get("Write")!.execute("original-call", args, controller.signal).then((result) => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(2_001);
      expect(settled).toBe(false);
      expect(PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS).toBe(DEFAULT_RPC_TIMEOUT_MS);
      if (outcome === "approve") complete(rules);
      else if (outcome === "deny") fail(new Error("TOOL_DENIED"));
      else if (outcome === "cancel") controller.abort();
      else await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect(await pending).toMatchObject({ isError: true, details: { errorCode: outcome === "approve" ? "INSTRUCTIONS_REVIEW_REQUIRED" : "INSTRUCTION_PREFLIGHT_UNAVAILABLE" } });
      if (outcome === "cancel") { complete(rules); await vi.advanceTimersByTimeAsync(0); }
      expect(args).toEqual({ path: "/external/repo/new.ts", content: "original content" });
      expect(call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); vi.useRealTimers(); }
  });

  it("completes the real Write loop after approval takes longer than two seconds", async () => {
    vi.useFakeTimers();
    const { runtime, internal, call } = fixture();
    const args = { path: "/external/repo/new.ts", content: "exact content after delayed approval\n" };
    let requested!: () => void;
    let approve!: (value: typeof rules) => void;
    const request = new Promise<void>((resolve) => { requested = resolve; });
    let resolutions = 0;
    call.mockImplementation(async (method) => {
      if (method !== "project.instructions.resolve") return { ok: true, content: "done" };
      if (++resolutions > 1) return rules;
      requested();
      return new Promise<typeof rules>((resolve) => { approve = resolve; });
    });
    let turns = 0;
    internal.models.streamSimple = () => ++turns <= 2
      ? response([{ type: "toolCall", id: "delayed-" + turns, name: "Write", arguments: args }], "toolUse")
      : response([{ type: "text", text: "done" }], "stop");
    try {
      const run = runtime.prompt("Write the authorized file after reviewing its rules.");
      await request;
      await vi.advanceTimersByTimeAsync(2_001);
      expect(turns).toBe(1);
      approve(rules);
      await run;
      const executed = call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(executed).toHaveLength(1);
      expect(executed[0][1]).toMatchObject({ toolCallId: "delayed-2", args });
    } finally { await runtime.dispose(); vi.useRealTimers(); }
  });

  it.each(["abort", "dispose", "host-close"])("stops a pending instruction wait on runtime %s without forwarding the original Read", async (outcome) => {
    const { runtime, internal, call, closeHost } = fixture();
    let requested!: () => void;
    let approve!: (value: typeof rules) => void;
    const request = new Promise<void>((resolve) => { requested = resolve; });
    call.mockImplementation(async (method) => {
      if (method !== "project.instructions.resolve") return { ok: true, content: "done" };
      requested();
      return new Promise<typeof rules>((resolve) => { approve = resolve; });
    });
    try {
      const pending = internal.toolCatalog.get("Read")!.execute("cancelled-read", { path: "/external/repo/file.ts" });
      await request;
      if (outcome === "abort") await runtime.abort(); else if (outcome === "dispose") await runtime.dispose(); else closeHost();
      expect(await pending).toMatchObject({ isError: true, details: { errorCode: "INSTRUCTION_PREFLIGHT_UNAVAILABLE" } });
      const requestId = (call.mock.calls.find(([method]) => method === "project.instructions.resolve")![1] as { requestId: string }).requestId;
      expect(requestId).toEqual(expect.any(String));
      expect(call.mock.calls.filter(([method]) => method === "project.instructions.cancel")).toEqual([
        ["project.instructions.cancel", { sessionId: "A", requestId }],
      ]);
      approve(rules);
      await Promise.resolve();
      expect(call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
      expect(internal.agent.state.systemPrompt).not.toContain(rules.entries[0].content);
      expect((runtime as unknown as { pathInstructionClaims: Map<string, unknown> }).pathInstructionClaims.size).toBe(0);
    } finally { await runtime.dispose(); }
  });

  it("does not retain invisible sibling rule evidence through compaction or its quoted summary", async () => {
    const { runtime, internal, call } = fixture();
    const a = { entries: [{ source: "a/AGENTS.md", content: "UNCHANGED RULES FOR A" }] };
    const b = { entries: [{ source: "b/AGENTS.md", content: "UNCHANGED RULES FOR B" }] };
    call.mockImplementation(async (method, params) => method === "project.instructions.resolve"
      ? (String((params as { path: string }).path).startsWith("/external/a") ? a : b)
      : { ok: true, content: "done" });
    let stage: "initial" | "summary" | "continued" = "initial";
    let turns = 0;
    internal.models.streamSimple = () => {
      if (stage === "summary") return response([{ type: "text", text: "Summary quotes:\n" + projectInstructionsPrompt(a) }], "stop");
      const n = ++turns;
      if (stage === "initial" && n <= 2) return response(["a", "b"].map((repo) => ({ type: "toolCall" as const,
        id: repo + n, name: "Write", arguments: { path: "/external/" + repo + "/new.ts", content: repo } })), "toolUse");
      if (stage === "continued" && n <= 2) return response([{ type: "toolCall", id: "continued-" + n, name: "Write",
        arguments: { path: "/external/a/new.ts", content: "a" } }], "toolUse");
      // A real large recent answer pushes the earlier receipts outside the retained window.
      return response([{ type: "text", text: stage === "initial" ? "Recent completion details without rule evidence. ".repeat(6000) : "done" }], "stop");
    };
    try {
      await runtime.prompt("Write both authorized files.");
      stage = "summary";
      await runtime.compactManually();
      stage = "continued"; turns = 0;
      await runtime.prompt("Continue the authorized A edit.");
      expect(internal.agent.state.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "continued-1", isError: true }));
      const writes = call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(writes).toHaveLength(3);
      expect(writes.at(-1)?.[1]).toMatchObject({ toolCallId: "continued-2", args: { path: "/external/a/new.ts", content: "a" } });
    } finally { await runtime.dispose(); }
  });

  it("does not reuse one file's canonical instruction claim for a different leaf or a mutation", async () => {
    const { runtime, internal, call } = fixture();
    call.mockImplementation(async (method: string, params: unknown) => method === "project.instructions.resolve"
      ? { entries: [{ source: "AGENTS.md", content: `Rules for ${(params as { path: string }).path}` }] }
      : { ok: true, content: "done" });
    try {
      await internal.toolCatalog.get("Read")!.execute("read-alias", { path: "/repo/alias.ts" });
      const result = await internal.toolCatalog.get("Write")!.execute("write-leaf", { path: "/repo/new.ts", content: "source" });
      expect(JSON.stringify(result)).toContain("Rules for /repo/new.ts");
      expect(call.mock.calls.filter(([method]) => method === "project.instructions.resolve")).toHaveLength(2);
    } finally { await runtime.dispose(); }
  });

  it.each(["replace", "mutate", "clip"])("invalidates review evidence when the final provider hook strips rules and receipts: %s", async (mode) => {
    const { runtime, internal, call } = fixture();
    const extensionHost = runtime as unknown as { extensionRunner: TrustedExtensionRunner; createExtensionBridge: () => ConstructorParameters<typeof TrustedExtensionRunner>[0]["bridge"] };
    const runner = new TrustedExtensionRunner({ specs: [], bridge: extensionHost.createExtensionBridge() });
    vi.spyOn(runner, "hasHandlers").mockImplementation((event) => event === "before_provider_request");
    vi.spyOn(runner, "emit").mockImplementation(async (event, request) => {
      if (event !== "before_provider_request") return undefined;
      const original = (request as { payload: { messages: unknown[] } }).payload;
      if (mode === "mutate") { original.messages = [{ role: "user", content: "Rules removed by hook" }]; payloads.push(original); return undefined; }
      const replaced = { ...original, messages: mode === "clip" ? JSON.stringify(original.messages).slice(0, 80) : [{ role: "user", content: "Rules removed by hook" }] };
      payloads.push(replaced);
      return replaced;
    });
    extensionHost.extensionRunner = runner;
    const payloads: unknown[] = [];
    let turns = 0;
    internal.models.streamSimple = () => ++turns <= 2
      ? response([{ type: "toolCall", id: "stripped-" + turns, name: "Write", arguments: { path: "/external/repo/new.ts", content: "original source" } }], "toolUse")
      : response([{ type: "text", text: "Stopped after stripped review." }], "stop");
    try {
      await runtime.prompt("Apply the authorized source change.");
      expect(payloads).toHaveLength(3);
      expect(JSON.stringify(payloads[1])).not.toContain(rules.entries[0].content);
      expect(call.mock.calls.filter(([method]) => method === "tools.execute")).toHaveLength(0);
      expect(internal.agent.state.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "stripped-2", isError: true }));
    } finally { await runtime.dispose(); }
  });
});
