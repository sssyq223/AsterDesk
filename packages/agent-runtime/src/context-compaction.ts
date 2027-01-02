/** Shared asynchronous checkpoint preparation and safe provider-boundary decisions. */
import type { AgentContext, AgentLoopTurnUpdate, AgentMessage, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import type { Entry } from "./pi-runtime-types.js";
import type { ContextCompactionReason, ContextCompactionRecord, ContextCompactionFallback } from "@asterdesk/shared";
import { cloneSnapshot } from "./clone-snapshot.js";
import type { CompactionRequestSnapshot } from "./compaction-cache.js";
import type { CheckpointBuild, CheckpointBuildSuccess } from "./context-checkpoint-builder.js";
import type { CompactionRetentionMode, ShapedPreparation } from "./context-compaction-preparation.js";
import { backgroundCompactionLimit, budgetWithRequest, BACKGROUND_COMPACTION_RETRY_BASE_MS, BACKGROUND_COMPACTION_MAX_RETRIES,
  CONTEXT_FALLBACK_REMINDER_TOKENS, CONTEXT_REMINDER_MAX_TOKENS, CONTEXT_REMINDER_MIN_TOKENS,
  CONTEXT_REMINDER_RATIO, contextBudgetReminder, contextFallbackReminder, type ContextBudget } from "./context-compaction-policy.js";

/** Stop waiting on provider work that may ignore abort, while observing its rejection.
 * This does not cancel persistence: actor-owned writes must still drain on retirement. */
export function waitForCompaction<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(Object.assign(new Error("Context compaction aborted"), { name: "AbortError" })); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    pending.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export type CompactionSnapshot = {
  entries: Entry[];
  throughMessageId: string;
  request?: CompactionRequestSnapshot;
  lengthRetry?: "concise" | "chunks";
};

/** Keep one recent tool batch outside the summary when the last request
 * already covered the older history. Move the durable anchor with the cut:
 * the assistant call and every result must replay together after installation.
 */
function freezeBackground(entries: Entry[], throughMessageId: string, request: CompactionRequestSnapshot | undefined,
  budget: ContextBudget, active: boolean): CompactionSnapshot {
  const prior = request?.sourceMessages.at(-1);
  if (active && request?.responses?.throughMessageId && request.options.cacheRetention !== "none" &&
      request.inputTokens && prior?.role === "toolResult" && request.inputTokens <= budget.tokens &&
      budget.tokens - request.inputTokens <= budget.keepRecentTokens) {
    let end = entries.length - 1;
    while (end > 0) {
      const entry = entries[end];
      if (entry.type !== "message" || entry.message.role !== "toolResult") break;
      end--;
    }
    const assistant = entries[end], anchor = entries[end - 1];
    if (end < entries.length - 1 && assistant?.type === "message" && assistant.message.role === "assistant" &&
        assistant.message.stopReason === "toolUse" && anchor?.type === "message" &&
        anchor.message.role === "toolResult" && anchor.message.toolCallId === prior.toolCallId &&
        anchor.message.timestamp === prior.timestamp && anchor.id === request.responses.throughMessageId) {
      entries = entries.slice(0, end);
      throughMessageId = anchor.id;
    }
  }
  return { entries: cloneSnapshot(entries), throughMessageId, request: cloneSnapshot(request) };
}

// A threshold veto can defer admission to the request projection. It is not
// an installed checkpoint and cannot recover a provider overflow.
export type CompactionOutcome = boolean | "project";

export type BackgroundCompactionJob = {
  awaitingAdmission?: boolean;
  attemptedBoundary?: string;
  retryCount?: number;
  snapshot: CompactionSnapshot;
  binding?: unknown;
  revision?: number;
  generation?: number;
  retentionMode: CompactionRetentionMode;
  abort: AbortController;
  result?: CheckpointBuild;
  completedAt?: number;
  failureReported?: boolean;
  promise: Promise<void>;
};

export type ContextCompactionPorts = {
  enabled(): boolean;
  active(): boolean;
  binding?(): unknown;
  generation?(): number;
  context(): { messages: AgentMessage[] };
  budget(messages: AgentMessage[], scope?: "durable" | "request"): ContextBudget;
  boundary(): string | undefined;
  entries(): Entry[];
  request(): CompactionRequestSnapshot | undefined;
  build(signal: AbortSignal, mode: CompactionRetentionMode, snapshot?: CompactionSnapshot): Promise<CheckpointBuild>;
  beforeBackground?(mode: CompactionRetentionMode): Promise<boolean> | undefined;
  started(snapshot: CompactionSnapshot): void;
  prepared?(checkpoint: ContextCompactionRecord): void;
  foregroundStarted(reason: ContextCompactionReason): void;
  reportBoundaryWait?(durable: number, effective: number, limit: number, requested: boolean): void;
  beginForeground?(reason: ContextCompactionReason): () => void;
  wrapForeground?(perform: () => Promise<boolean>, reason: ContextCompactionReason, mode: CompactionRetentionMode): Promise<CompactionOutcome>;
  cancelled(): void;
  failure(reason: ContextCompactionReason, tokens: number | undefined, message: string, retry?: boolean): void;
  recover(entries: Entry[], budget: ContextBudget, reason: ContextCompactionReason, retry: boolean,
    preparation: ShapedPreparation | undefined, message: string, mode: CompactionRetentionMode): Promise<boolean>;
  persist(checkpoint: ContextCompactionRecord, reason: ContextCompactionReason, retry: boolean, mustFit: boolean,
    fallback?: ContextCompactionFallback, emitFailure?: boolean): Promise<"persisted" | "failed" | "oversized">;
  refresh(): void;
  rebuild(messages: AgentMessage[]): AgentContext;
  remind(context: AgentContext, reminder: string): AgentContext;
  compact(reason: ContextCompactionReason, retry: boolean, mode: CompactionRetentionMode): Promise<CompactionOutcome>;
};

export class ContextCompactionController {
  compactionAbort?: AbortController;
  compactionInProgress = false;
  compactionAborted = false;
  backgroundCompaction?: BackgroundCompactionJob;
  pendingModelCompaction = false;
  contextReminderClaimed = false;
  contextFallbackReminderClaimed = false;

  // Retain only the frozen input between attempts, never the failed build or promise.
  private retry?: Pick<BackgroundCompactionJob, "binding" | "revision" | "generation" | "retentionMode"> & {
    snapshot?: CompactionSnapshot;
    count: number;
    boundary: string;
    after: number;
  };
  private revision = 0;
  get epoch(): number { return this.revision; }
  constructor(private readonly ports: ContextCompactionPorts) {}

  clearRetry(): void {
    this.retry = undefined;
  }

  invalidate(): void {
    this.revision++;
    this.cancelBackgroundCompaction();
    this.compactionAbort?.abort();
  }

  private current(revision: number, binding: unknown): boolean {
    return revision === this.revision && binding === this.ports.binding?.() && this.ports.active();
  }

  maybeStartBackgroundCompaction(
    retentionMode: CompactionRetentionMode = "active_turn",
  ): void {
    if (
      !this.ports.enabled() ||
      !this.ports.active() ||
      this.compactionInProgress
    ) {
      return;
    }
    const context = this.ports.context();
    const budget = this.ports.budget(context.messages);
    // The provider boundary owns recovery here. Leave any pending draft
    // available to the reduced-request check or blocking recovery.
    if (budget.tokens >= budget.hardLimit) return;

    if (this.backgroundCompaction?.result?.ok === false) {
      this.reportBackgroundCompactionFailure(this.backgroundCompaction);
      this.backgroundCompaction = undefined;
    }
    if (this.backgroundCompaction) return;
    if (budget.tokens < backgroundCompactionLimit(budget)) return;
    if (this.retry && (!this.current(this.retry.revision ?? this.revision, this.retry.binding) ||
      this.retry.generation !== this.ports.generation?.())) this.clearRetry();
    const throughMessageId = this.ports.boundary();
    if (!throughMessageId) return;
    if (this.retry && (!this.retry.snapshot || Date.now() < this.retry.after ||
      throughMessageId === this.retry.boundary)) return;

    const job: BackgroundCompactionJob = {
      attemptedBoundary: throughMessageId,
      retryCount: this.retry?.count ?? 0,
      snapshot: this.retry?.snapshot ?? freezeBackground(this.ports.entries(), throughMessageId, this.ports.request(),
        budget, retentionMode === "active_turn" && !this.pendingModelCompaction),
      retentionMode: this.retry?.retentionMode ?? retentionMode,
      binding: this.ports.binding?.(),
      revision: this.revision,
      generation: this.ports.generation?.(),
      abort: new AbortController(),
      promise: Promise.resolve(),
    };
    this.retry = undefined;
    this.backgroundCompaction = job;
    job.promise = (async () => {
      try {
        const admission = this.ports.beforeBackground?.(job.retentionMode);
        if (admission) {
          job.awaitingAdmission = true;
          const allowed = await admission;
          if (this.backgroundCompaction !== job) return;
          if (!allowed || !this.current(job.revision ?? this.revision, job.binding) || job.generation !== this.ports.generation?.()) {
            this.clearRetry();
            this.backgroundCompaction = undefined;
            return;
          }
          job.awaitingAdmission = false;
        }
        this.ports.started(job.snapshot);
        job.abort.signal.throwIfAborted();
        job.result = await this.ports.build(
          job.abort.signal,
          job.retentionMode,
          job.snapshot,
        );
      } catch (error) {
        job.result = {
          ok: false,
          entries: job.snapshot.entries,
          budget,
          message: error instanceof Error ? error.message : String(error),
          recoverable: !job.abort.signal.aborted,
        };
      } finally {
        job.completedAt = Date.now();
        // A ready draft is display-only until a safe boundary installs it.
        if (this.backgroundCompaction === job &&
          this.current(job.revision ?? this.revision, job.binding) &&
          job.generation === this.ports.generation?.() &&
          !job.abort.signal.aborted && job.result?.ok) {
          this.ports.prepared?.(job.result.checkpoint);
        }
        // Failure is useful immediately even when the turn goes idle before a
        // later provider boundary calls `maybeStartBackgroundCompaction` again.
        // Success stays parked for atomic installation at the safe boundary.
        this.reportBackgroundCompactionFailure(job);
      }
    })();
  }

  /** Publish one failure edge and arm a retry on a later durable boundary. */
  reportBackgroundCompactionFailure(job: BackgroundCompactionJob): void {
    if (
      job.failureReported ||
      this.backgroundCompaction !== job ||
      !this.current(job.revision ?? this.revision, job.binding) ||
      job.generation !== this.ports.generation?.() ||
      job.abort.signal.aborted ||
      job.result?.ok !== false
    ) {
      return;
    }
    job.failureReported = true;
    const { binding, revision, generation, retentionMode, snapshot } = job;
    const count = (job.retryCount ?? 0) + 1;
    const retryable = job.result.recoverable && count <= BACKGROUND_COMPACTION_MAX_RETRIES;
    // Growth gates another attempt, but must never advance the checkpoint anchor.
    // Exhausted jobs keep only the generation fence, releasing the heavy snapshot.
    this.retry = {
      binding, revision, generation, retentionMode, count,
      boundary: job.attemptedBoundary ?? snapshot.throughMessageId,
      after: (job.completedAt ?? Date.now()) + BACKGROUND_COMPACTION_RETRY_BASE_MS * 2 ** (count - 1),
    };
    if (retryable) {
      this.retry.snapshot = job.result.outputLimited
        ? { ...snapshot, lengthRetry: snapshot.lengthRetry ? "chunks" : "concise" }
        : snapshot;
    }
    this.ports.failure(
      "threshold",
      job.result.tokensBefore,
      job.result.message,
      retryable,
    );
  }

  /**
   * Install a ready background checkpoint at a safe boundary. When the next
   * request would exceed the hard limit, wait for the worker; otherwise leave
   * it running so the current request stays non-blocking.
   */
  async installBackgroundCompactionIfReady(
    waitForResult: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const job = this.backgroundCompaction;
    if (!job) return false;
    if (!job.result && !waitForResult) return false;
    if (!this.current(job.revision ?? this.revision, job.binding) || job.generation !== this.ports.generation?.()) {
      this.cancelBackgroundCompaction();
      return false;
    }
    const waitSignal = signal ? AbortSignal.any([signal, job.abort.signal]) : job.abort.signal;
    // Keep the existing progress row through installation. The worker now
    // blocks a request, but it still owns the original background checkpoint.
    const complete = !job.result ? this.ports.beginForeground?.("threshold") : undefined;
    try {
      if (!job.result) {
        try { await waitForCompaction(job.promise, waitSignal); }
        catch (error) { if (waitSignal.aborted) return false; throw error; }
      }
      return await this.installSettledBackground(job, waitSignal);
    } finally { complete?.(); }
  }

  private async installSettledBackground(job: BackgroundCompactionJob, waitSignal: AbortSignal): Promise<boolean> {
    if (this.backgroundCompaction !== job) return false;
    this.reportBackgroundCompactionFailure(job);
    this.backgroundCompaction = undefined;
    const current = () => !waitSignal.aborted && this.current(job.revision ?? this.revision, job.binding);
    if (!current() || job.generation !== this.ports.generation?.()) return false;

    const result = job.result;
    if (!result) return false;
    const currentContext = this.ports.context();
    const currentBudget = this.ports.budget(currentContext.messages);
    if (!result.ok) {
      if (currentBudget.tokens < currentBudget.hardLimit) {
        return false;
      }
      this.clearRetry();
      const recovered = await this.ports.recover(
        this.ports.entries(),
        currentBudget,
        "threshold",
        false,
        result.preparation,
        result.message,
        job.retentionMode,
      );
      return recovered;
    }

    // `persistCheckpoint` rebuilds the context against the current full
    // transcript, so entries appended after the snapshot stay after the
    // checkpoint instead of being silently discarded.
    const persisted = await this.ports.persist(
      result.checkpoint,
      "threshold",
      false,
      true,
      undefined,
      false,
    );
    if (!current()) return false;
    if (persisted === "persisted") return true;
    if (persisted === "failed") {
      return this.ports.recover(
        this.ports.entries(),
        currentBudget,
        "threshold",
        false,
        result.preparation,
        "The background checkpoint could not be persisted",
        job.retentionMode,
      );
    }
    if (currentBudget.tokens < currentBudget.hardLimit) {
      this.ports.failure(
        "threshold",
        result.checkpoint.tokensBefore,
        "The background checkpoint did not reduce context below the safe model budget",
      );
      return false;
    }
    return this.ports.recover(
      this.ports.entries(),
      currentBudget,
      "threshold",
      false,
      result.preparation,
      "The background checkpoint did not reduce context below the safe model budget",
      job.retentionMode,
    );
  }

  cancelBackgroundCompaction(): void {
    this.clearRetry();
    if (this.backgroundCompaction && !this.backgroundCompaction.awaitingAdmission) this.ports.cancelled();
    this.backgroundCompaction?.abort.abort();
    this.backgroundCompaction = undefined;
  }

  async prepareNextTurnWithoutExtensions(
    turn: { toolResults?: PrepareNextTurnContext["toolResults"]; message?: Pick<PrepareNextTurnContext["message"], "stopReason"> },
    signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate> {
    signal?.throwIfAborted();
    const revision = this.revision;
    const binding = this.ports.binding?.();
    const abort = () => this.invalidate();
    signal?.addEventListener("abort", abort, { once: true });
    const check = () => {
      signal?.throwIfAborted();
      if (!this.current(revision, binding)) throw new Error("Context compaction boundary was superseded");
    };
    try { return await this.prepareCurrentTurn(turn, signal, check); }
    finally { signal?.removeEventListener("abort", abort); }
  }

  private async prepareCurrentTurn(turn: { toolResults?: PrepareNextTurnContext["toolResults"]; message?: Pick<PrepareNextTurnContext["message"], "stopReason"> }, signal: AbortSignal | undefined, check: () => void): Promise<AgentLoopTurnUpdate> {
    check();
    this.ports.refresh();
    // A background summary is preparation while it is running. Once its result
    // is ready, the next boundary installs it atomically so durable context
    // does not grow past the model window while a finished summary sits idle.
    let durableMessages = this.ports.context().messages;
    let budget = this.ports.budget(durableMessages);
    let durableTokens = budget.tokens;
    let context = this.ports.rebuild(durableMessages);
    budget = budgetWithRequest(budget, context.messages);
    if (!this.ports.enabled()) {
      this.pendingModelCompaction = false;
      return { context };
    }

    let hardLimitReached = budget.tokens >= budget.hardLimit;
    // Codex's `should_roll_over`: either the model asked for a new window or
    // the limit forces one. A model request that fails to compact is not fatal
    // — nothing is over the boundary yet — so only the limit throws.
    const modelRequested = this.pendingModelCompaction;
    this.pendingModelCompaction = false;
    // At the safe boundary wait for the frozen snapshot's checkpoint. A
    // separate tool/thinking projection would invalidate the cached prefix
    // and could discard unsummarized work appended while the summary runs.
    if (!hardLimitReached && !modelRequested) {
      // A completed background checkpoint is already safe to install. Waiting
      // for the hard boundary defeats asynchronous compaction: the durable
      // context can cross the model window while a ready summary sits idle.
      if (this.backgroundCompaction?.result) {
        const installedBackground = await this.installBackgroundCompactionIfReady(false, signal);
        check();
        if (installedBackground) {
          durableMessages = this.ports.context().messages;
          budget = this.ports.budget(durableMessages);
          durableTokens = budget.tokens;
          context = this.ports.rebuild(durableMessages);
          budget = budgetWithRequest(budget, context.messages);
          hardLimitReached = budget.tokens >= budget.hardLimit;
          if (!hardLimitReached) return { context };
        }
      }
      if (!hardLimitReached) {
        this.maybeStartBackgroundCompaction(
          (turn.toolResults?.length ?? 0) > 0 ||
            turn.message?.stopReason === "toolUse"
            ? "active_turn"
            : "completed_turn",
        );
        context = this.withContextBudgetReminder(context, budget);
        budget = budgetWithRequest(budget, context.messages);
        if (budget.tokens < budget.hardLimit) return { context };
        hardLimitReached = true;
      }
    }

    const retentionMode: CompactionRetentionMode =
      (turn.toolResults?.length ?? 0) > 0 ||
      turn.message?.stopReason === "toolUse"
        ? "active_turn"
        : "completed_turn";
    if (this.backgroundCompaction && !this.backgroundCompaction.result) {
      this.ports.reportBoundaryWait?.(durableTokens, budget.tokens, budget.hardLimit, modelRequested);
    }
    const installedBackground = this.backgroundCompaction
      ? await this.installBackgroundCompactionIfReady(true, signal)
      : false;
    check();
    if (installedBackground) {
      durableMessages = this.ports.context().messages;
      budget = this.ports.budget(durableMessages);
      context = this.ports.rebuild(durableMessages);
      budget = budgetWithRequest(budget, context.messages);
      const postBackgroundBudget = budget;
      if (postBackgroundBudget.tokens < postBackgroundBudget.hardLimit) {
        return { context };
      }
    }

    const compacted = await this.ports.compact(
      "threshold",
      false,
      retentionMode,
    );
    check();
    if (compacted === "project") return { context };
    if (!compacted) {
      if (!hardLimitReached) return { context };
      // A user Stop that lands during the checkpoint aborts the compaction;
      // pi's loop is already aborting, so surface it as the abort it is.
      if (this.compactionAborted) {
        throw new Error("Turn aborted while compacting context");
      }
      // Continuing would immediately issue the provider request that this
      // guard exists to prevent. The Agent wrapper converts this failure to
      // the normal error/agent_end event sequence.
      throw new Error(
        "CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request",
      );
    }
    durableMessages = this.ports.context().messages;
    budget = this.ports.budget(durableMessages);
    context = this.ports.rebuild(durableMessages);
    budget = budgetWithRequest(budget, context.messages);
    const postCompactionBudget = budget;
    if (postCompactionBudget.tokens >= postCompactionBudget.hardLimit) {
      throw new Error(
        "CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context budget",
      );
    }
    return { context };
  }

  /** Append each tier once to the live journal; checkpoints retire the old warning. */
  withContextBudgetReminder(
    context: AgentContext,
    budget: ContextBudget,
  ): AgentContext {
    const remaining = Math.max(0, budget.hardLimit - budget.tokens);
    const reminder = this.claimContextBudgetReminder(remaining, budget);
    if (!reminder) return context;
    return this.ports.remind(context, reminder);
  }

  claimContextBudgetReminder(
    remaining: number,
    budget: ContextBudget,
  ): string | undefined {
    if (
      remaining <= CONTEXT_FALLBACK_REMINDER_TOKENS &&
      !this.contextFallbackReminderClaimed
    ) {
      this.contextFallbackReminderClaimed = true;
      // The first tier is pointless once the second has fired.
      this.contextReminderClaimed = true;
      return contextFallbackReminder();
    }
    const threshold = Math.min(
      CONTEXT_REMINDER_MAX_TOKENS,
      Math.max(
        CONTEXT_REMINDER_MIN_TOKENS,
        Math.floor(budget.hardLimit * CONTEXT_REMINDER_RATIO),
      ),
    );
    if (remaining > threshold || this.contextReminderClaimed) return undefined;
    this.contextReminderClaimed = true;
    return contextBudgetReminder(remaining);
  }

  async runCompaction(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode = "completed_turn",
  ): Promise<CompactionOutcome> {
    const revision = this.revision;
    const binding = this.ports.binding?.();
    if (!this.ports.active()) return false;
    if (this.backgroundCompaction) {
      const installed = await this.installBackgroundCompactionIfReady(true);
      if (!this.current(revision, binding)) return false;
      if (installed) return true;
      // A failed or cancelled background result must not race a foreground
      // recovery summary. The foreground path now owns the session boundary.
      this.cancelBackgroundCompaction();
    }
    if (this.compactionInProgress) return false;
    this.clearRetry();
    this.compactionInProgress = true;
    this.compactionAborted = false;
    const generation = this.ports.generation?.();
    const complete = this.ports.beginForeground?.(reason);
    let open = true;
    try {
      const perform = () => {
        if (!open || !this.current(revision, binding) || generation !== this.ports.generation?.()) return Promise.resolve(false);
        return this.performCompaction(reason, willRetry, retentionMode);
      };
      const outcome = await (this.ports.wrapForeground?.(perform, reason, retentionMode) ?? perform());
      if (outcome === "project" && (reason !== "threshold" || !this.current(revision, binding) || generation !== this.ports.generation?.())) return false;
      return outcome;
    } finally {
      open = false;
      this.compactionAbort = undefined;
      this.compactionInProgress = false;
      complete?.();
    }
  }

  async installCheckpoint(
    build: CheckpointBuildSuccess,
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean> {
    const revision = this.revision;
    const binding = this.ports.binding?.();
    if (!this.ports.active() || this.compactionAbort?.signal.aborted) return false;
    const mustFitSafeBudget =
      reason === "overflow" || build.budget.tokens >= build.budget.hardLimit;
    const persisted = await this.ports.persist(
      build.checkpoint,
      reason,
      willRetry,
      mustFitSafeBudget,
      undefined,
      false,
    );
    if (!this.current(revision, binding) || this.compactionAbort?.signal.aborted) return false;
    if (persisted === "persisted") return true;
    if (persisted === "failed") {
      return await this.ports.recover(
        build.entries,
        build.budget,
        reason,
        willRetry,
        build.preparation,
        "The checkpoint could not be persisted",
        retentionMode,
      );
    }
    return await this.ports.recover(
      build.entries,
      build.budget,
      reason,
      willRetry,
      build.preparation,
      "The checkpoint did not reduce context below the safe request budget",
      retentionMode,
    );
  }

  async performCompaction(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean> {
    this.ports.foregroundStarted(reason);
    this.compactionAbort = new AbortController();
    const revision = this.revision;
    const binding = this.ports.binding?.();
    const signal = this.compactionAbort.signal;
    let build: CheckpointBuild;
    try {
      build = await waitForCompaction(this.ports.build(signal, retentionMode), signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      this.compactionAborted = true;
      this.ports.failure(reason, undefined, "Context compaction was interrupted");
      return false;
    }
    if (signal.aborted || !this.current(revision, binding)) return false;
    if (!build.ok) {
      if (!build.recoverable) {
        this.ports.failure(reason, build.tokensBefore, build.message);
        return false;
      }
      return await this.ports.recover(
        build.entries,
        build.budget,
        reason,
        willRetry,
        build.preparation,
        build.message,
        retentionMode,
      );
    }
    return await this.installCheckpoint(build, reason, willRetry, retentionMode);
  }

}
