import type {
  AgentContext, AgentTool, AgentToolCall, AgentToolResult,
  BeforeToolCallContext, BeforeToolCallResult, AfterToolCallContext, AfterToolCallResult,
} from "@earendil-works/pi-agent-core";
import { validateToolArguments, type AssistantMessage } from "@earendil-works/pi-ai";
import { EXEC_LIMITS, EXEC_READ_TOOL_NAMES, type ExecCallRecord } from "./limits.js";

export type ExecBindings = {
  tools(): readonly AgentTool[];
  context(): AgentContext;
  issuingMessage(call: AgentToolCall): AssistantMessage;
  allowed(): boolean;
  before(context: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined>;
  after(context: AfterToolCallContext): Promise<AfterToolCallResult | undefined>;
  onFailure?(callId: string): void;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("exec nested call was cancelled.");
}

/** Only currently exposed native read tools can cross the VM/Host boundary. */
export class NestedReadRunner {
  readonly calls: ExecCallRecord[] = [];
  private readonly pending = new Set<Promise<string>>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private closed = false;
  private terminated = false;

  constructor(
    private readonly callerId: string,
    private readonly bindings: ExecBindings,
    private readonly changed: () => void,
  ) {}

  get terminate(): boolean { return this.terminated; }

  readableTools(): readonly AgentTool[] {
    return !this.terminated && this.bindings.allowed()
      ? this.bindings.tools().filter((tool) => EXEC_READ_TOOL_NAMES.has(tool.name))
      : [];
  }

  run(name: string, args: unknown, signal: AbortSignal): Promise<string> {
    if (this.closed || this.terminated) return Promise.reject(new Error("This exec invocation has ended."));
    if (this.calls.length >= EXEC_LIMITS.maxCalls) return Promise.reject(new Error(`exec permits at most ${EXEC_LIMITS.maxCalls} nested calls.`));
    const json = JSON.stringify(args ?? {});
    if (Buffer.byteLength(json, "utf8") > EXEC_LIMITS.maxArgumentBytes) return Promise.reject(new Error("exec tool arguments exceed the 64 KiB limit."));
    const record: ExecCallRecord = {
      id: `${this.callerId}/read/${this.calls.length + 1}`,
      name, status: "running", startedAt: new Date().toISOString(),
      ...(json.length <= EXEC_LIMITS.maxRecordedArgumentChars ? { arguments: JSON.parse(json) as unknown } : { argumentsChars: json.length }),
    };
    this.calls.push(record);
    this.changed();
    const pending = this.execute(record, args, signal);
    this.pending.add(pending);
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending));
    return pending;
  }

  async settle(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.pending]);
  }

  private async acquire(signal: AbortSignal): Promise<() => void> {
    aborted(signal);
    if (this.active >= EXEC_LIMITS.maxConcurrentCalls) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          const index = this.waiters.indexOf(grant);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error("exec nested call was cancelled while queued."));
        };
        const grant = () => { signal.removeEventListener("abort", cancel); resolve(); };
        this.waiters.push(grant);
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      });
    } else {
      this.active++;
    }
    return () => {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    };
  }

  private async execute(record: ExecCallRecord, rawArgs: unknown, signal: AbortSignal): Promise<string> {
    const started = performance.now();
    let release: (() => void) | undefined;
    try {
      release = await this.acquire(signal);
      aborted(signal);
      const tool = this.readableTools().find((candidate) => candidate.name === record.name);
      if (!tool) throw new Error(`${record.name} is not an available exec read tool.`);
      const original: AgentToolCall = { type: "toolCall", id: record.id, name: record.name, arguments: {} };
      const prepared: unknown = tool.prepareArguments ? tool.prepareArguments(rawArgs) : rawArgs;
      const call: AgentToolCall = { ...original, arguments: prepared as AgentToolCall["arguments"] };
      const args: unknown = validateToolArguments(tool, call);
      const assistantMessage = this.bindings.issuingMessage(call);
      const context = this.bindings.context();
      const before = await this.bindings.before({ assistantMessage, toolCall: call, args, context });
      if (before?.terminate) this.terminated = true;
      if (before?.block) throw new Error(before.reason ?? "Nested call was blocked.");
      aborted(signal);
      if (!this.readableTools().some((candidate) => candidate.name === record.name)) throw new Error("The session no longer permits this exec read tool.");
      let result: AgentToolResult<unknown>;
      let isError = false;
      try {
        result = await tool.execute(record.id, args, signal);
      } catch (error) {
        result = { content: [{ type: "text", text: errorMessage(error) }], details: {} };
        isError = true;
      }
      const after = await this.bindings.after({ assistantMessage, toolCall: call, args, result, isError, context: this.bindings.context() });
      result = {
        ...result,
        ...(after?.content !== undefined ? { content: after.content } : {}),
        ...(after?.details !== undefined ? { details: after.details } : {}),
        ...(after?.terminate !== undefined ? { terminate: after.terminate } : {}),
      };
      if (result.terminate) this.terminated = true;
      isError = after?.isError ?? isError;
      aborted(signal);
      const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
      if (isError) throw new Error(text || "Nested read failed.");
      record.status = "ok";
      return text;
    } catch (error) {
      record.status = signal.aborted ? "cancelled" : "error";
      record.error = errorMessage(error).slice(0, 500);
      throw error;
    } finally {
      release?.();
      record.completedAt = new Date().toISOString();
      record.durationMs = Math.round(performance.now() - started);
      this.changed();
    }
  }
}
