import { replaceHistory, restoreAgentContext } from "./agent-transcript.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import { type Agent, type AgentContext, type AgentMessage, type PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import { type MessageEntry } from "./pi-runtime-types.js";
import type { Api, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { contextCompactionMark, type ContextCompactionMark, checkpointGeneration, type ContextCompactionRecord } from "@asterdesk/shared";
import { cloneSnapshot } from "./clone-snapshot.js";
import { isRecord } from "./agent-messages.js";
import { captureCompactionRequest, type CompactionRequestSnapshot } from "./compaction-cache.js";
import { buildContextCheckpoint, reasoningReplayIdentity } from "./context-checkpoint-builder.js";
import { ContextCompactionController, waitForCompaction, type CompactionSnapshot } from "./context-compaction.js";
import { contextBudget, type CompactionStrategy } from "./context-compaction-policy.js";
import type { CompactionRetentionMode } from "./context-compaction-preparation.js";
import type { CompactionBinding } from "./context-compaction-summary.js";
import { delegateEntry, delegateEntryId, validDelegateContext } from "./delegate-context.js";
import { retainCompactionImages } from "./compaction-images.js";
import { reduceRequestContext } from "./request-context-reduction.js";
import { alignRetainedReasoningIdentity } from "./reasoning-replay.js";
import { buildSessionContext, normalizeToolCallPairs, restoredContextEntries } from "./session-context.js";
import { stampUserMessagesForLlm } from "./message-timestamps.js";

/** Child ownership adapter; summary and boundary algorithms live in the shared controller. */
export class SubagentContext {
  readonly entries: MessageEntry[];
  checkpoint?: ContextCompactionRecord;
  readonly controller: ContextCompactionController;
  private request?: CompactionRequestSnapshot;
  private lineage?: { source: Context["messages"]; sent: Context["messages"] };
  private marks: ContextCompactionMark[] = [];
  private pending?: ContextCompactionMark;
  private revision = 0;
  private closed = false;
  private readonly workers = new Set<Promise<unknown>>();
  private readonly abort = new AbortController();
  private readonly signal: AbortSignal;

  constructor(private readonly options: {
    owner: string;
    sessionId: string;
    agent: Agent;
    entries?: MessageEntry[];
    checkpoint?: ContextCompactionRecord;
    enabled: boolean;
    strategy: CompactionStrategy;
    binding(): CompactionBinding;
    signal: AbortSignal;
    persist?: (checkpoint: ContextCompactionRecord, signal: AbortSignal) => Promise<void>;
    progress?: (marks: ContextCompactionMark[]) => void;
    installed?: () => void;
    preserveToolResultText?: (message: AgentMessage, text: string) => boolean;
  }) {
    this.entries = cloneSnapshot(options.entries ?? []);
    this.checkpoint = options.checkpoint && cloneSnapshot(options.checkpoint);
    this.signal = AbortSignal.any([options.signal, this.abort.signal]);
    this.controller = new ContextCompactionController({
      enabled: () => options.enabled,
      active: () => this.active(),
      binding: () => JSON.stringify({ model: options.binding().model, provider: options.binding().provider, revision: this.revision }),
      generation: () => (this.checkpoint ? checkpointGeneration(this.checkpoint.details) : 0),
      context: () => this.context(),
      budget: (messages, scope) => contextBudget(options.binding().model, messages, scope),
      boundary: () => this.entries.at(-1)?.id,
      entries: () => restoredContextEntries(this.entries, this.checkpoint),
      request: () => this.request,
      build: (signal, mode, snapshot) => this.build(signal, mode, snapshot),
      started: () => this.startProgress(),
      foregroundStarted: () => this.startProgress(),
      cancelled: () => this.finishProgress("interrupted"),
      failure: (_reason, _tokens, message) => {
        this.finishProgress("failed");
        if (this.active()) console.warn("[agent-runtime] Child context compaction:", options.owner, message);
      },
      recover: async (_entries, _budget, _reason, _retry, _preparation, message) => {
        this.finishProgress("failed");
        if (this.active()) console.warn("[agent-runtime] Child checkpoint unchanged:", options.owner, message);
        return false;
      },
      persist: (checkpoint, _reason, _retry, mustFit) => this.persist(checkpoint, mustFit),
      refresh: () => {},
      rebuild: (messages) => this.rebuild(messages),
      compact: (reason, retry, mode) => this.controller.runCompaction(reason, retry, mode),
    });
  }

  private startProgress(): void {
    if (!this.active()) return;
    this.pending = {
      id: this.pending?.id ?? randomUUID(),
      throughMessageId: this.pending?.throughMessageId ?? this.entries.at(-1)?.id ?? delegateEntryId(this.options.owner, "input"),
      phase: "running", attempt: (this.pending?.attempt ?? 0) + 1,
      generation: 0, summarized: false, summaryTokens: 0,
    };
    this.options.progress?.([...this.marks, this.pending]);
  }

  private finishProgress(result: "failed" | "interrupted" | ContextCompactionRecord): void {
    if (!this.pending && typeof result === "string") return;
    const mark = typeof result === "string"
      ? { ...this.pending!, phase: result }
      : contextCompactionMark(result);
    this.pending = undefined;
    // Keep only lightweight anchors. The checkpoint already owns the latest summary.
    const { summary: _summary, ...anchor } = mark;
    this.marks = [...this.marks.slice(-127), anchor];
    this.options.progress?.(this.marks);
  }

  private active(): boolean { return !this.closed && !this.signal.aborted; }
  private assertActive(): void {
    if (!this.active()) throw Object.assign(new Error("Child context was aborted"), { name: "AbortError" });
  }
  private track<T>(promise: Promise<T>): Promise<T> {
    this.workers.add(promise);
    void promise.finally(() => this.workers.delete(promise)).catch(() => {});
    return promise;
  }
  private context(checkpoint = this.checkpoint) {
    return buildSessionContext(restoredContextEntries(this.entries, checkpoint), reasoningReplayIdentity(this.options.binding().model));
  }
  project(messages: AgentMessage[]) {
    return alignRetainedReasoningIdentity(convertToLlm(stampUserMessagesForLlm(normalizeToolCallPairs(messages))),
      reasoningReplayIdentity(this.options.binding().model));
  }
  private rebuild(messages: AgentMessage[]): AgentContext {
    const budget = contextBudget(this.options.binding().model, messages);
    const reduced = reduceRequestContext(messages, { pressureTokens: budget.tokens, hardLimit: budget.hardLimit,
      preserveToolResultText: this.options.preserveToolResultText });
    this.lineage = cloneSnapshot({ source: this.project(messages), sent: this.project(reduced.messages) });
    const { state } = this.options.agent;
    return restoreAgentContext(state, reduced.messages, state.tools);
  }

  record(message: AgentMessage, id: string): void {
    if (!this.active() || this.entries.some((entry) => entry.id === id)) return;
    if (message.role === "assistant" && (["error", "aborted", "deferred"].includes(message.stopReason) || !message.content.length)) return;
    this.entries.push(delegateEntry(this.entries, id, message));
  }
  input(task: string, timestamp: number): void {
    this.record({ role: "user", content: [{ type: "text", text: task }], timestamp }, delegateEntryId(this.options.owner, "input"));
  }
  capture(model: Model<Api>, context: Context, options: SimpleStreamOptions): void {
    this.assertActive();
    const budget = contextBudget(model, context.messages as AgentMessage[], "request");
    if (this.options.enabled && budget.tokens >= budget.hardLimit) {
      throw new Error("CONTEXT_COMPACTION_FAILED: child provider request exceeds the safe model budget");
    }
    this.request = captureCompactionRequest(model, context, options, this.lineage);
  }
  usage(message: AgentMessage): void {
    if (message.role !== "assistant" || ["error", "aborted"].includes(message.stopReason) || !this.request) return;
    const usage = message.usage;
    const tokens = usage && usage.input + usage.cacheRead + usage.cacheWrite;
    if (tokens && tokens > 0) this.request.inputTokens = tokens;
  }
  background(): void {
    if (this.active()) this.controller.maybeStartBackgroundCompaction("active_turn");
  }
  async prepare(turn: PrepareNextTurnContext): Promise<{ context: AgentContext }> {
    this.assertActive();
    const revision = this.revision;
    const update = await this.controller.prepareNextTurnWithoutExtensions(turn, this.signal);
    this.assertActive();
    if (revision !== this.revision) throw new Error("CONTEXT_COMPACTION_FAILED: child binding changed at provider boundary");
    return { context: update.context ?? this.rebuild(this.context().messages) };
  }

  private build(signal: AbortSignal, mode: CompactionRetentionMode, snapshot?: CompactionSnapshot) {
    const revision = this.revision;
    const generation = (this.checkpoint ? checkpointGeneration(this.checkpoint.details) : 0);
    const binding = this.options.binding();
    const pending = buildContextCheckpoint({
      entries: snapshot?.entries ?? restoredContextEntries(this.entries, this.checkpoint),
      throughMessageId: snapshot?.throughMessageId ?? this.entries.at(-1)?.id,
      previousCheckpoint: this.checkpoint, request: snapshot ? snapshot.request : this.request,
      binding, enabled: this.options.enabled, strategy: this.options.strategy,
      details: { usageInvalidThroughMessageId: this.entries.at(-1)?.id },
    }, AbortSignal.any([signal, this.signal]), mode).then((result) => {
      if (!this.active() || revision !== this.revision || generation !== (this.checkpoint ? checkpointGeneration(this.checkpoint.details) : 0)) {
        return { ok: false as const, entries: result.entries, budget: result.budget,
          message: "Child context build was superseded", recoverable: false };
      }
      return result;
    });
    return waitForCompaction(pending, AbortSignal.any([signal, this.signal]));
  }

  private persist(checkpoint: ContextCompactionRecord, mustFit: boolean): Promise<"persisted" | "failed" | "oversized"> {
    return this.track(this.persistCurrent(checkpoint, mustFit));
  }
  private async persistCurrent(checkpoint: ContextCompactionRecord, mustFit: boolean): Promise<"persisted" | "failed" | "oversized"> {
    if (!this.active()) return "failed";
    const revision = this.revision;
    const generation = (this.checkpoint ? checkpointGeneration(this.checkpoint.details) : 0);
    const binding = JSON.stringify({ model: this.options.binding().model, provider: this.options.binding().provider });
    const epoch = this.controller.epoch;
    if (checkpointGeneration(checkpoint.details) !== generation + 1) return "failed";
    checkpoint = retainCompactionImages({ ...checkpoint, details: {
      ...(isRecord(checkpoint.details) ? checkpoint.details : {}),
      ...(this.pending ? { presentation: { id: this.pending.id, throughMessageId: this.pending.throughMessageId } } : {}),
      previousDelegateMarks: this.marks.slice(-127),
      usageInvalidThroughMessageId: this.entries.at(-1)?.id,
    } }, this.entries, checkpoint.throughMessageId, this.checkpoint, delegateEntryId(this.options.owner, "input"));
    const budget = contextBudget(this.options.binding().model, this.context(checkpoint).messages);
    if (mustFit && budget.tokens >= budget.hardLimit) return "oversized";
    try {
      if (!validDelegateContext({ version: 1, delegateSessionId: this.options.owner, checkpoint }, this.options.owner)) {
        throw new Error("Invalid or oversized delegate checkpoint");
      }
      if (!this.options.persist) throw new Error("Child checkpoint persistence is unavailable");
      await this.options.persist(cloneSnapshot(checkpoint), this.signal);
    } catch (error) {
      if (this.active()) console.warn("[agent-runtime] Child checkpoint persistence failed:", this.options.owner, String(error));
      return "failed";
    }
    if (!this.active() || revision !== this.revision || generation !== (this.checkpoint ? checkpointGeneration(this.checkpoint.details) : 0) ||
      epoch !== this.controller.epoch || binding !== JSON.stringify({ model: this.options.binding().model, provider: this.options.binding().provider })) return "failed";
    const current = contextBudget(this.options.binding().model, this.context(checkpoint).messages);
    if (mustFit && current.tokens >= current.hardLimit) return "oversized";
    this.checkpoint = checkpoint;
    this.request = undefined;
    this.lineage = undefined;
    this.controller.backgroundCompactionRestartCount = 0;
    this.controller.backgroundCompactionRetryAfter = 0;
    this.controller.backgroundCompactionFailedBoundary = undefined;
    this.controller.contextReminderClaimed = false;
    this.controller.contextFallbackReminderClaimed = false;
    replaceHistory(this.options.agent.state, this.context().messages);
    this.finishProgress(checkpoint);
    this.options.installed?.();
    return "persisted";
  }
  invalidate(): void {
    this.finishProgress("interrupted");
    this.revision++;
    this.controller.invalidate();
    this.request = undefined;
    this.lineage = undefined;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    this.invalidate();
    while (this.workers.size) await Promise.allSettled([...this.workers]);
  }
}
