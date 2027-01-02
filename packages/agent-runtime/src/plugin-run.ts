import { validateToolCall, type AssistantMessage, type Context, type Message, type ToolCall, type Usage } from "@earendil-works/pi-ai";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { createRunModel, type RunStream } from "./plugin-run-model.js";
import { editingToolGuidance, searchToolGuidance } from "./tool-guidance.js";
import { isRecord, jsonBytes, RUN_LIMITS, validateRunStart, type RunEvent, type RunMessage, type RunResult, type RunStart, type RunToolResult } from "./plugin-run-protocol.js";

class RunFault extends Error {
  constructor(readonly code: string, readonly stage: NonNullable<RunResult["error"]>["stage"], readonly stopReason: RunResult["stopReason"] = "failed") { super(code); }
}

/** Abort wins even if an external callback ignores its signal; late settlements are observed. */
export function runAbortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(new RunFault("RUN_CANCELLED", "finalize", "cancelled")); };
    work.then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export type IsolatedRunOptions = {
  start: RunStart;
  provider?: RuntimeProviderConfig;
  signal?: AbortSignal;
  stream?: RunStream;
  executeTool: (id: string, name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<RunToolResult>;
  onEvent?: (event: RunEvent) => void;
};

/** One ephemeral run. No session runtime, history store, extensions or implicit context. */
export class IsolatedPluginRun {
  readonly signal: AbortSignal;
  private readonly abort = new AbortController();
  private paused = false;
  private wake?: () => void;
  private terminal = false;
  private started = false;
  private stopReason?: RunResult["stopReason"];
  private queue: RunMessage[] = [];
  private queuedBytes = 0;
  private readonly accepted = new Set<string>();
  private readonly undelivered = new Set<string>();
  private readonly result: RunResult;

  constructor(private readonly options: IsolatedRunOptions) {
    this.signal = this.abort.signal;
    this.result = { runId: options.start.runId, text: "", stopReason: "failed", turns: 0, toolCalls: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false } };
  }

  pause(): void { if (!this.terminal && !this.signal.aborted) this.paused = true; }
  resume(): void {
    if (this.terminal || this.signal.aborted) return;
    this.paused = false;
    this.wake?.();
  }
  stop(reason: "cancelled" | "timeout" | "failed" = "cancelled"): void {
    if (this.terminal || this.signal.aborted) return;
    this.stopReason = reason;
    this.abort.abort();
    this.wake?.();
  }

  /** Atomic admission; the parent uses the same bounds before issuing its receipt. */
  send(messages: RunMessage[]): { acceptedIds: string[]; rejectedIds: string[] } {
    const ids = messages.map(m => m.id);
    const bytes = jsonBytes(messages);
    const invalid = this.terminal || this.signal.aborted || messages.length === 0 ||
      this.queue.length + messages.length > RUN_LIMITS.queueMessages || this.accepted.size + messages.length > RUN_LIMITS.sentMessages ||
      this.queuedBytes + bytes > RUN_LIMITS.queueBytes || new Set(ids).size !== ids.length ||
      messages.some(m => typeof m.id !== "string" || !/^[\w-]{1,128}$/.test(m.id) || m.role !== "user" || typeof m.content !== "string" || this.accepted.has(m.id));
    if (invalid) return { acceptedIds: [], rejectedIds: ids };
    this.queue.push(...messages.map(m => ({ ...m })));
    this.queuedBytes += bytes;
    for (const id of ids) { this.accepted.add(id); this.undelivered.add(id); }
    return { acceptedIds: ids, rejectedIds: [] };
  }

  private emit(event: Omit<RunEvent, "runId">): void {
    if (this.terminal || (this.signal.aborted && event.type !== "state")) return;
    try { this.options.onEvent?.({ runId: this.result.runId, ...event }); }
    catch { throw new RunFault("EVENT_CALLBACK_FAILED", "finalize"); }
  }

  private async boundary(): Promise<void> {
    if (this.signal.aborted) throw new RunFault("RUN_CANCELLED", "finalize", "cancelled");
    if (this.paused) {
      this.emit({ type: "state", state: "paused" });
      while (this.paused && !this.signal.aborted) {
        await new Promise<void>(resolve => { this.wake = resolve; if (!this.paused || this.signal.aborted) resolve(); });
        this.wake = undefined;
      }
      if (!this.signal.aborted) this.emit({ type: "state", state: "running" });
    }
    if (this.signal.aborted) throw new RunFault("RUN_CANCELLED", "finalize", "cancelled");
  }

  private addUsage(usage: Usage | undefined, known: boolean): void {
    const aggregate = this.result.usage;
    const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    if (!known || !usage || !valid(usage.input) || !valid(usage.output)) aggregate.incomplete = true;
    if (valid(usage?.input)) aggregate.inputTokens += usage.input;
    if (valid(usage?.output)) aggregate.outputTokens += usage.output;
    if (valid(usage?.cacheRead) && aggregate.cacheReadTokens !== undefined) aggregate.cacheReadTokens += usage.cacheRead;
    else delete aggregate.cacheReadTokens;
    if (valid(usage?.cacheWrite) && aggregate.cacheWriteTokens !== undefined) aggregate.cacheWriteTokens += usage.cacheWrite;
    else delete aggregate.cacheWriteTokens;
    if (!valid(usage?.cacheRead) || !valid(usage?.cacheWrite)) aggregate.incomplete = true;
  }

  private usedTokens(): number {
    const usage = this.result.usage;
    return usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  }

  async run(): Promise<RunResult> {
    if (this.started) throw new Error("RUN_ALREADY_STARTED");
    this.started = true;
    const outerAbort = () => this.stop();
    const outer = this.options.signal;
    outer?.addEventListener("abort", outerAbort, { once: true });
    if (outer?.aborted) this.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stage: NonNullable<RunResult["error"]>["stage"] = "setup";
    let activeTool: string | undefined;
    let modelInFlight = false;
    try {
      validateRunStart(this.options.start);
      const { input, tools, thinkingLevel } = this.options.start;
      timer = setTimeout(() => this.stop("timeout"), input.timeoutMs ?? 120_000);
      const provider = this.options.provider ?? this.options.start.provider;
      const binding = createRunModel(provider, thinkingLevel, this.options.stream);
      const model = binding.model;
      const emptyUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const messages: Message[] = input.messages.map(message => message.role === "user"
        ? { role: "user", content: message.content, timestamp: Date.now() }
        : { role: "assistant", content: [{ type: "text", text: message.content }], api: model.api,
            provider: model.provider, model: model.id, usage: emptyUsage, stopReason: "stop", timestamp: Date.now() });
      const names = new Set(tools.map(t => t.name));
      const system = [input.system, searchToolGuidance(names), editingToolGuidance(names)].filter(Boolean).join("\n\n");
      const context: Context = { messages, tools, ...(system ? { systemPrompt: system } : {}) };
      this.emit({ type: "state", state: "running" });
      for (;;) {
        await this.boundary();
        if (this.result.turns >= (input.maxTurns ?? 8)) { this.result.stopReason = "max_turns"; break; }
        if (input.maxTokens !== undefined && (this.result.usage.incomplete || this.usedTokens() >= input.maxTokens)) {
          this.result.stopReason = "max_tokens"; break;
        }
        this.result.turns++;
        this.emit({ type: "turn", turn: this.result.turns });
        await this.boundary();
        const pending = this.queue.splice(0);
        this.queuedBytes = 0;
        for (const message of pending) messages.push({ role: "user", content: message.content, timestamp: Date.now() });
        stage = "context";
        if (jsonBytes(context) > RUN_LIMITS.contextBytes) throw new RunFault("CONTEXT_LIMIT", stage);
        stage = "model";
        const remaining = input.maxTokens === undefined ? undefined : Math.max(1, input.maxTokens - this.usedTokens());
        modelInFlight = true;
        const textBeforeTurn = this.result.text.length;
        let generatedBytes = 0;
        const reply = binding.request(context, this.signal, remaining === undefined ? undefined : Math.min(remaining, model.maxTokens), () => this.boundary());
        const consume = async (): Promise<AssistantMessage> => {
          for await (const event of reply.stream) {
            if (this.signal.aborted) break;
            if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
              generatedBytes += Buffer.byteLength(event.delta);
              if (generatedBytes > RUN_LIMITS.frameBytes) throw new RunFault("OUTPUT_LIMIT", "model");
            }
            if ((event.type === "thinking_start" || event.type === "toolcall_end") && jsonBytes(event.partial.content) > RUN_LIMITS.frameBytes) throw new RunFault("OUTPUT_LIMIT", "model");
            if (event.type === "start" || event.type === "done") for (const message of pending) this.undelivered.delete(message.id);
            if (event.type === "text_delta") {
              if (Buffer.byteLength(this.result.text + event.delta) > RUN_LIMITS.textBytes) throw new RunFault("OUTPUT_LIMIT", "model");
              this.result.text += event.delta;
              this.emit({ type: "text", text: event.delta, turn: this.result.turns });
            }
          }
          return reply.stream.result();
        };
        const assistant = await runAbortable(consume(), this.signal);
        modelInFlight = false;
        this.addUsage(assistant.usage, reply.usageKnown() && !reply.retried());
        if (assistant.stopReason === "aborted") throw new RunFault("MODEL_CANCELLED", "model", "cancelled");
        if (assistant.stopReason === "error") throw new RunFault("MODEL_FAILED", "model");
        if (assistant.stopReason === "pending" || assistant.stopReason === "deferred") throw new RunFault("MODEL_INCOMPLETE", "model");
        if (this.signal.aborted) throw new RunFault("RUN_CANCELLED", "finalize", "cancelled");
        if (this.result.text.length === textBeforeTurn) {
          const text = assistant.content.filter(block => block.type === "text").map(block => block.text).join("");
          if (Buffer.byteLength(this.result.text + text) > RUN_LIMITS.textBytes) throw new RunFault("OUTPUT_LIMIT", "model");
          if (text) { this.result.text += text; this.emit({ type: "text", text, turn: this.result.turns }); }
        }
        if (input.maxTokens !== undefined && (this.result.usage.incomplete || this.usedTokens() >= input.maxTokens)) {
          this.result.stopReason = "max_tokens"; break;
        }
        if (assistant.stopReason === "length") { this.result.stopReason = "max_tokens"; break; }
        if (Buffer.byteLength(JSON.stringify(assistant.content)) > RUN_LIMITS.frameBytes) throw new RunFault("OUTPUT_LIMIT", "model");
        messages.push(assistant);
        const calls = assistant.content.filter((block): block is ToolCall => block.type === "toolCall");
        if (calls.length > RUN_LIMITS.toolCalls - this.result.toolCalls) throw new RunFault("TOOL_CALL_LIMIT", "validation");
        for (const call of calls) {
          await this.boundary();
          stage = "validation";
          activeTool = names.has(call.name) ? call.name : undefined;
          if (!names.has(call.name)) throw new RunFault("TOOL_NOT_GRANTED", stage, "denied");
          if (jsonBytes(call.arguments) > RUN_LIMITS.argumentBytes) throw new RunFault("TOOL_ARGUMENT_LIMIT", stage);
          let args: unknown;
          try { args = validateToolCall(tools, call); } catch { throw new RunFault("TOOL_ARGUMENT_INVALID", stage); }
          if (!isRecord(args)) throw new RunFault("TOOL_ARGUMENT_INVALID", stage);
          // Main and host-core still own containment, leases and line-anchor validation.
          await this.boundary();
          stage = "tool";
          this.result.toolCalls++;
          this.emit({ type: "tool", name: call.name, turn: this.result.turns });
          await this.boundary();
          if (this.signal.aborted) throw new RunFault("RUN_CANCELLED", "tool", "cancelled");
          const response = await runAbortable(this.options.executeTool(call.id, call.name, args, this.signal), this.signal);
          if (response.denied) throw new RunFault("TOOL_DENIED", "tool", "denied");
          if (jsonBytes(response.content) > RUN_LIMITS.textBytes) throw new RunFault("TOOL_OUTPUT_LIMIT", "tool");
          messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name,
            content: [{ type: "text", text: typeof response.content === "string" ? response.content : JSON.stringify(response.content) ?? "" }],
            isError: !response.ok || Boolean(response.isError), timestamp: Date.now() });
          activeTool = undefined;
        }
        if (!calls.length && this.queue.length === 0) { this.result.stopReason = "completed"; break; }
      }
    } catch (error) {
      if (modelInFlight) this.result.usage.incomplete = true;
      const fault = error instanceof RunFault ? error : new RunFault(stage === "setup" ? "INVALID_SETUP" : "RUN_FAILED", stage);
      this.result.stopReason = this.stopReason ?? fault.stopReason;
      if (!["cancelled", "timeout"].includes(this.result.stopReason)) this.result.error = {
        code: fault.code, stage: fault.stage, retryable: false,
        ...(activeTool ? { toolName: activeTool } : {}), ...(this.result.turns ? { turn: this.result.turns } : {}),
      };
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", outerAbort);
      this.wake?.();
      this.wake = undefined;
      this.result.pendingMessageCount = this.undelivered.size;
      this.result.undeliveredMessageIds = [...this.undelivered];
      // Close admission before notifying observers of the terminal state.
      this.terminal = true;
      try { this.options.onEvent?.({ runId: this.result.runId, type: "state", state: this.result.stopReason }); }
      catch { this.result.stopReason = "failed"; this.result.error = { code: "EVENT_CALLBACK_FAILED", stage: "finalize", retryable: false }; }
      this.abort.abort();
      this.queue = [];
    }
    return this.result;
  }
}
