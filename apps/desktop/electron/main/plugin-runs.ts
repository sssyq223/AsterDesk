import { randomUUID } from "node:crypto";
import type { PluginRunControl, PluginRunEvent, PluginRunInput, PluginRunResult, PluginRunStatus } from "@asterdesk/plugin-sdk";

export type RunCommand = { action: "pause" | "resume" | "send"; messages?: Array<{ id: string; role: "user"; content: string }> };
export type PluginRunExecutionContext = {
  runId: string;
  pluginId: string;
  root: string | null;
  signal: AbortSignal;
  assertCurrent: () => void;
  onEvent: (event: PluginRunEvent) => void;
  onControl: (handler: (control: RunCommand) => void) => () => void;
};
export type PluginRunExecute = (input: PluginRunInput, context: PluginRunExecutionContext) => Promise<PluginRunResult>;
type Entry = {
  owner: object;
  pluginId: string;
  input: PluginRunInput;
  root: string | null;
  status: PluginRunStatus;
  assertCurrent: () => void;
  emit: (event: PluginRunEvent) => void;
  controller: AbortController;
  done: Promise<PluginRunResult>;
  resolve: (result: PluginRunResult) => void;
  timer: ReturnType<typeof setTimeout>;
  monitor?: ReturnType<typeof setInterval>;
  commands: RunCommand[];
  control?: (command: RunCommand) => void;
  sent: string[];
  sendBytes: number;
  started: boolean;
  settled: boolean;
  released: boolean;
};
const error = (code: string, message: string) => Object.assign(new Error(message), { code });
const terminal = (runId: string, stopReason: PluginRunResult["stopReason"]): PluginRunResult => ({ runId, text: "", stopReason, turns: 0, toolCalls: 0, usage: { inputTokens: 0, outputTokens: 0, incomplete: true } });

/** Owner identity is a loaded instance, never a caller-supplied plugin or session ID. */
export class PluginRuns {
  private readonly entries = new Map<string, Entry>();
  private readonly admissions = new Map<string, number[]>();
  private running = 0;
  private readonly execute: PluginRunExecute;
  private readonly now: () => number;
  constructor(execute: PluginRunExecute, now = () => Date.now()) { this.execute = execute; this.now = now; }

  async start(owner: object, pluginId: string, input: PluginRunInput, root: string | null, assertCurrent: () => void, emit: Entry["emit"]): Promise<PluginRunResult | PluginRunStatus> {
    assertCurrent();
    this.prune(owner);
    const recent = (this.admissions.get(pluginId) ?? []).filter(at => at > this.now() - 60_000);
    if (recent.length >= 8 || [...this.entries.values()].filter(entry => !entry.settled).length >= 32 || [...this.entries.values()].filter(entry => entry.owner === owner && !entry.settled).length >= 8) throw error("LIMIT_EXCEEDED", "agent.run admission limit exceeded");
    recent.push(this.now());
    this.admissions.set(pluginId, recent);
    const runId = randomUUID();
    let resolve!: Entry["resolve"];
    const done = new Promise<PluginRunResult>(finish => { resolve = finish; });
    const entry: Entry = {
      owner, pluginId, input, root, assertCurrent, emit, controller: new AbortController(), done, resolve,
      status: { runId, ...(input.agentId ? { agentId: input.agentId } : {}), state: "queued" },
      timer: setTimeout(() => this.stop(entry, "timeout"), input.timeoutMs ?? 120_000),
      commands: [], sent: [], sendBytes: 0, started: false, settled: false, released: false,
    };
    entry.timer.unref?.();
    entry.monitor = setInterval(() => { try { entry.assertCurrent(); } catch { this.stop(entry, "denied"); } }, 500);
    entry.monitor.unref?.();
    this.entries.set(runId, entry);
    this.notify(entry);
    this.pump();
    return input.background ? this.snapshot(entry) : done;
  }

  control(owner: object, input: PluginRunControl): PluginRunStatus {
    const entry = this.entries.get(input.runId);
    if (!entry || entry.owner !== owner) throw error("NOT_FOUND", "Run not found");
    entry.assertCurrent();
    if (input.action === "status") return this.snapshot(entry);
    if (input.action === "stop") { this.stop(entry, "cancelled"); return this.snapshot(entry); }
    if (entry.settled || entry.controller.signal.aborted) throw error("INVALID_ARGUMENT", "Run has finished");
    if (input.action === "send") {
      const messages = input.messages.map(message => ({ ...message, id: randomUUID() }));
      const bytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
      // Match the child's pending queue before issuing a receipt; no drain ACK exists.
      if (entry.sent.length + messages.length > 32 || entry.sendBytes + bytes > 64 * 1024) throw error("LIMIT_EXCEEDED", "Run message limit exceeded");
      entry.sent.push(...messages.map(message => message.id));
      entry.sendBytes += bytes;
      this.command(entry, { action: "send", messages });
      return { ...this.snapshot(entry), acceptedMessageIds: messages.map(message => message.id) };
    }
    const paused = input.action === "pause";
    if ((entry.status.state === "paused") !== paused) {
      entry.status.state = paused ? "paused" : entry.started ? "running" : "queued";
      this.command(entry, { action: input.action });
      this.notify(entry);
      this.pump();
    }
    return this.snapshot(entry);
  }

  cancelOwner(owner: object): void {
    for (const [id, entry] of this.entries) if (entry.owner === owner) { entry.released = true; this.stop(entry, "cancelled"); if (entry.settled) this.entries.delete(id); }
  }

  private command(entry: Entry, command: RunCommand) {
    if (entry.control) entry.control(command);
    else {
      // Only the latest pause state matters before execution begins.
      if (command.action !== "send") entry.commands = entry.commands.filter(item => item.action === "send");
      entry.commands.push(command);
    }
  }
  private stop(entry: Entry, reason: PluginRunResult["stopReason"]) {
    if (entry.settled || entry.controller.signal.aborted) return;
    entry.controller.abort(reason);
    if (!entry.started) { this.finish(entry, { ...terminal(entry.status.runId, reason), pendingMessageCount: entry.sent.length, undeliveredMessageIds: [...entry.sent] }); this.pump(); }
    else { entry.status.state = "stopping"; this.notify(entry); }
  }
  private snapshot(entry: Entry): PluginRunStatus { return structuredClone(entry.status); }
  private notify(entry: Entry) {
    try { entry.emit({ runId: entry.status.runId, type: "state", state: entry.status.state }); } catch { /* Observer faults cannot affect execution. */ }
  }
  private finish(entry: Entry, result: PluginRunResult) {
    if (entry.settled) return;
    const unforwarded = entry.commands.flatMap(command => command.action === "send" ? (command.messages ?? []).map(message => message.id) : []);
    if (unforwarded.length) {
      const ids = [...new Set([...(result.undeliveredMessageIds ?? []), ...unforwarded])];
      result = { ...result, pendingMessageCount: ids.length, undeliveredMessageIds: ids };
    }
    entry.settled = true;
    clearTimeout(entry.timer);
    clearInterval(entry.monitor);
    entry.control = undefined;
    entry.commands = [];
    entry.status = { ...entry.status, state: "finished", result };
    this.notify(entry);
    entry.resolve(structuredClone(result));
    this.prune(entry.owner);
    if (entry.released) this.entries.delete(entry.status.runId);
  }
  private prune(owner: object) {
    const finished = [...this.entries.values()].filter(entry => entry.owner === owner && entry.settled);
    for (const entry of finished.slice(0, Math.max(0, finished.length - 32))) this.entries.delete(entry.status.runId);
    for (const [id, recent] of this.admissions) if (!recent.some(at => at > this.now() - 60_000)) this.admissions.delete(id);
  }
  private pump() {
    for (const entry of this.entries.values()) {
      if (this.running >= 8) break;
      if (entry.started || entry.settled || entry.status.state !== "queued") continue;
      if ([...this.entries.values()].filter(other => other.owner === entry.owner && other.started && !other.settled).length >= 2) continue;
      entry.started = true;
      entry.status.state = "running";
      this.running++;
      this.notify(entry);
      void this.executeEntry(entry);
    }
  }
  private async executeEntry(entry: Entry) {
    try {
      entry.assertCurrent();
      const result = await this.execute(entry.input, {
        runId: entry.status.runId, pluginId: entry.pluginId, root: entry.root, signal: entry.controller.signal, assertCurrent: entry.assertCurrent,
        onControl: handler => { entry.control = handler; for (const command of entry.commands.splice(0)) handler(command); return () => { if (entry.control === handler) entry.control = undefined; }; },
        onEvent: event => {
          if (entry.settled || entry.controller.signal.aborted) return;
          entry.assertCurrent();
          if (event.runId !== entry.status.runId) return;
          // Main owns status; child state acknowledgements never resurrect a stopped run.
          if (event.type === "state") return;
          try { entry.emit(event); } catch { /* Observer faults cannot affect execution. */ }
        },
      });
      const reason = entry.controller.signal.reason;
      this.finish(entry, entry.controller.signal.aborted ? { ...result, stopReason: reason === "timeout" || reason === "denied" ? reason : "cancelled" } : result);
    } catch {
      const reason = entry.controller.signal.reason;
      this.finish(entry, terminal(entry.status.runId, reason === "timeout" || reason === "denied" || reason === "cancelled" ? reason : "failed"));
    } finally {
      this.running--;
      this.pump();
    }
  }
}
