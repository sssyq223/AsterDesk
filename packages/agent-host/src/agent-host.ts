import type { AgentQueueChangedEvent } from "@asterdesk/shared";
import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentPromptAttachment,
  AgentStatus,
  AskToolRequest,
  PlanningStateEvent,
  QueuedTurnSummary,
  RacpApprovalRequest,
  RacpApprovalResponse,
  RacpApprovalResult,
  RacpCursor,
  RacpInputRequest,
  RacpInputResponse,
  RacpItemSummary,
  RacpItemType,
  RacpLimits,
  RacpOperation,
  RacpPermissionMode,
  RacpPlanningState,
  RacpPolicy,
  RacpRequestContext,
  RacpRole,
  RacpSession,
  RacpSessionSnapshot,
  RacpSessionStatus,
  RacpTurn,
  RacpTurnAdmission,
  ToolPermissionRequest,
  UiMessage,
} from "@asterdesk/shared";
import {
  RACP_ACTIVE_TURN_STATUSES,
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  applyMessageUpdate,
  providerReconnectState,
  providerWaitingState,
  providerOutputClearsReconnect,
  deltaStreamPayloadFits,
  effectiveRemotePermissionMode,
  racpKindForAgentEvent,
  rolesAllowOperation,
} from "@asterdesk/shared";

import { ApprovalBroker, type ApprovalPort } from "./approvals.js";
import { racpError } from "./errors.js";
import { sessionActivity } from "./session-activity.js";
import { EventHub, type SubscribeParams, type SubscribeResult, type SubscriptionSink } from "./event-log.js";
import {
  MemoryQueueStore,
  RandomIds,
  SystemClock,
  type Clock,
  type IdSource,
  type Principal,
  type QueueReorderDirection,
  type QueueStore,
  type QueuedTurnRecord,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
} from "./ports.js";
import { TurnQueue } from "./turn-queue.js";

export type AgentHostOptions = {
  runtime: RuntimePort;
  sessions: SessionPort;
  approvals: ApprovalPort;
  queueStore?: QueueStore;
  clock?: Clock;
  ids?: IdSource;
  limits?: Partial<RacpLimits>;
  /** Trusted in-process principal identity only; never changes advertised RACP limits. */
  localQueueAdmission?: { principal: Principal; maxPerSession: number };
  policy?: Partial<RacpPolicy>;
  /** Lifetime for approvals raised while no remote subscriber is attached. */
  localApprovalLifetimeMs?: number;
  /** Whether Host policy lets remote approvers grant `allow-session`. */
  allowRemoteSessionGrants?: boolean;
  /** Bound on the transcript page in a snapshot. */
  snapshotItems?: number;
  /** Called after any change to a session's queue, with the new entries. */
  onQueueChange?: (sessionId: string, entries: QueueEntryView[], dispatch?: AgentQueueChangedEvent["dispatch"]) => void;
};

/** A queued turn together with the prompt it will send. */
export type QueueEntryView = {
  turn: RacpTurn;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  attachments?: AgentPromptAttachment[];
  /** Set only for promoted entries; entries are already in delivery order. */
  priority?: number;
  queueStatus?: QueuedTurnSummary["queueStatus"];
};

export type StartTurnParams = {
  sessionId: string;
  idempotencyKey?: string;
  admission?: RacpTurnAdmission;
  input: {
    text: string;
    attachments?: AgentPromptAttachment[];
    sessionMessageId?: string;
    /** Client-chosen id for the durable user row (D288). */
    userMessageId?: string;
  };
  context: RacpRequestContext;
};

export type StartTurnResult = { accepted: true; turn: RacpTurn; cursor: RacpCursor };

export type AttachParams = {
  sessionId: string;
  role?: RacpRole;
  after?: RacpCursor;
  includeSnapshot?: boolean;
  deferContextUsage?: boolean;
};

export type AttachResult = {
  session: RacpSession;
  role: RacpRole;
  replayComplete: boolean;
  resyncReason?: "epoch" | "evicted" | "ahead";
  snapshot?: RacpSessionSnapshot;
};

type TurnRecord = RacpTurn & {
  /** The runtime's own turn id when it differs from the RACP id (queued turns). */
  runtimeTurnId?: string;
  /** Renderer collaboration message that owns this turn, when present. */
  sessionMessageId?: string;
  principalSubject?: string;
};

type SessionState = {
  activity?: RacpSession["activity"];
  contextUsage?: RacpSessionSnapshot["contextUsage"];
  providerReconnect?: RacpSessionSnapshot["providerReconnect"];
  providerWaiting?: RacpSessionSnapshot["providerWaiting"];
  id: string;
  revision: number;
  status: RacpSessionStatus;
  planningState: RacpPlanningState;
  pendingPlanId?: string;
  /** Host-core owns proposal transitions; runtime status is only a projection. */
  authoritativePlanning?: PlanningStateEvent;
  closedPlanIds: Set<string>;
  permissionMode: RacpPermissionMode;
  activeTurnId?: string;
  lastTurnStartedAt?: string;
  lastTurnStatus?: RacpSession["lastTurnStatus"];
  turns: Map<string, TurnRecord>;
  activeItems: Map<string, RacpItemSummary>;
  updatedActiveItemIds: Set<string>;
  pendingInputs: Map<string, { request: RacpInputRequest; original: AskToolRequest }>;
  /** True while at least one remote subscriber is attached. */
  remoteSubscribers: number;
};

type IdempotencyEntry = { turnId: string; inputHash: string };

const MAX_IDEMPOTENCY_ENTRIES = 2000;
const MAX_TURNS_PER_SESSION = 200;
const LEGACY_CONTINUE_PROMPTS = new Set([
  "Continue the user's unfinished task.",
  "Continue the current task",
  "继续用户未完成的任务",
  "继续当前任务",
  "繼續使用者未完成的任務",
  "繼續當前任務",
  "Kullanıcının bitmemiş görevine devam et.",
  "Geçerli göreve devam et",
  "사용자가 완료하지 못한 작업을 계속하세요.",
  "현재 작업 계속",
  "Continuar con la tarea inacabada del usuario.",
  "Continuar la tarea actual",
  "Continuer la tâche inachevée de l'utilisateur.",
  "Continuer la tâche en cours",
  "Mit der unvollendeten Aufgabe des Benutzers fortfahren.",
  "Mit der aktuellen Aufgabe fortfahren",
]);

function isLegacyContinuePrompt(record: { content: string; createdAt: number }): boolean {
  // These exact phrases were generated by the removed Continue button. They
  // never represent a fresh user decision, regardless of how recently an old
  // build persisted them. Keep the age-independent check so a quick restart
  // cannot replay one before the old 30-minute grace period expires.
  void record.createdAt;
  return LEGACY_CONTINUE_PROMPTS.has(record.content.trim().replace(/\s+/g, " "));
}

/**
 * The headless Agent Host module (rollout R1, D374/D375). It owns session
 * and turn admission, the per-session turn queue, the approval broker, the
 * in-memory event log with epochs, and the snapshot builder, and it has no
 * Electron dependency. Desktop IPC, the local MCP control plane, RACP, and
 * the messaging integration are callers of this one object.
 */
export class AgentHost {
  readonly hub: EventHub;
  readonly queue: TurnQueue;
  readonly approvals: ApprovalBroker;
  readonly limits: RacpLimits;
  readonly policy: RacpPolicy;

  private readonly runtime: RuntimePort;
  private readonly sessions: SessionPort;
  private readonly clock: Clock;
  private readonly ids: IdSource;
  private readonly localApprovalLifetimeMs: number;
  private readonly allowRemoteSessionGrants: boolean;
  private readonly snapshotItems: number;
  private readonly onQueueChange?: (sessionId: string, entries: QueueEntryView[], dispatch?: AgentQueueChangedEvent["dispatch"]) => void;
  private readonly states = new Map<string, SessionState>();
  private readonly turnIndex = new Map<string, string>();
  private readonly runtimeAliases = new Map<string, string>();
  /** Exact record removed from the queue while runtime.prompt awaits its ACK. */
  private readonly dispatchingQueued = new Map<string, { turnId: string; runtimeTurnId?: string }>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  /** Accepted steering awaiting durable queue removal: never dispatch it again. */
  private readonly deliveredImmediate = new Set<string>();
  private readonly uncertainImmediate = new Map<string, string>();
  private readonly sendingImmediate = new Set<string>();
  private readonly contextQueuePaused = new Set<string>();
  private readonly draining = new Set<string>();
  private readonly drainPending = new Set<string>();
  /** A pass that arrived while one was running: the queue must be looked at again. */
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly localQueueAdmission: AgentHostOptions["localQueueAdmission"];

  constructor(options: AgentHostOptions) {
    this.runtime = options.runtime;
    this.sessions = options.sessions;
    this.clock = options.clock ?? new SystemClock();
    this.ids = options.ids ?? new RandomIds();
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    this.localQueueAdmission = options.localQueueAdmission;
    if (this.localQueueAdmission && (!Number.isInteger(this.localQueueAdmission.maxPerSession) ||
      this.localQueueAdmission.maxPerSession < 0 || this.localQueueAdmission.maxPerSession > 100)) {
      throw new Error("local queue capacity must be an integer between 0 and 100");
    }
    this.policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
    this.localApprovalLifetimeMs = options.localApprovalLifetimeMs ?? 120_000;
    this.allowRemoteSessionGrants = options.allowRemoteSessionGrants ?? false;
    this.snapshotItems = options.snapshotItems ?? 50;
    this.onQueueChange = options.onQueueChange;
    this.hub = new EventHub({ clock: this.clock, ids: this.ids, limits: this.limits });
    this.queue = new TurnQueue(options.queueStore ?? new MemoryQueueStore(), this.limits.maxQueuedTurnsPerSession);
    this.approvals = new ApprovalBroker(options.approvals, this.clock);
  }

  /** Restore persisted queue records; every restored session starts held. */
  async start(): Promise<void> {
    await this.queue.restore();
    // Older builds persisted the Continue button as a normal queue item. Those
    // records have no user intent left to honor, so discard them at restore
    // instead of allowing a later queue boundary to send them.
    await this.queue.removeMatching(isLegacyContinuePrompt);
  }

  // -------------------------------------------------------------------------
  // Ingest from the runtime / Electron Main
  // -------------------------------------------------------------------------

  /**
   * Feed one normalized runtime event. `interrupted` says the Host recorded
   * the turn as aborted or stopped, so `agent_end` becomes `turn.interrupted`.
   */
  ingest(envelope: AgentEventEnvelope, meta: { interrupted?: boolean } = {}): void {
    // Local generation previews never enter remote activity, replay or snapshots.
    if (envelope.event.type === "write_progress") return;
    const state = this.state(envelope.sessionId);
    const event = envelope.event;
    const adoptsDispatch =
      (event.type === "agent_start" ||
        (event.type === "message_start" && event.message.role === "user")) &&
      !envelope.parentToolCallId;
    const turnId = envelope.turnId ? this.resolveTurnId(state, envelope.turnId, adoptsDispatch) : state.activeTurnId;
    const mapping = racpKindForAgentEvent(event.type, { interrupted: meta.interrupted });
    const meta2 = {
      turnId,
      parentToolCallId: envelope.parentToolCallId,
      agentName: envelope.agentName,
    };

    const previousActivity = this.catalogueActivity(state);
    if (!envelope.parentToolCallId && (!turnId || !state.activeTurnId || turnId === state.activeTurnId)) {
      if (event.type === "status") {
        const running = event.status.isRunning && !!state.activeTurnId;
        state.providerReconnect = running ? providerReconnectState(event.status.activity) : undefined;
        state.providerWaiting = running ? providerWaitingState(event.status.activity) ?? undefined : undefined;
      }
      else if (event.type === "agent_start" ||
        (state.providerReconnect && providerOutputClearsReconnect(event, state.providerReconnect.since, envelope.ts))) {
        state.providerReconnect = undefined;
      }
    }
    if (!envelope.parentToolCallId && (!turnId || !state.activeTurnId || turnId === state.activeTurnId) &&
      (event.type === "agent_start" || (state.providerWaiting && providerOutputClearsReconnect(event, state.providerWaiting.since, envelope.ts)))) state.providerWaiting = undefined;
    if (event.type !== "agent_start" || !envelope.parentToolCallId) {
      state.activity = sessionActivity(state.activity, event,
        event.type === "message_update" ? state.activeItems.get(event.message.id)?.content as UiMessage | undefined : undefined);
    }
    const activity = this.catalogueActivity(state);
    if (JSON.stringify(previousActivity) !== JSON.stringify(activity)) this.hub.publish({
      scope: "host", sessionId: state.id, revision: state.revision, kind: "session.activity",
      payload: { sessionId: state.id, activity: activity ?? null },
    });
    switch (event.type) {
      case "agent_start": {
        const turn = this.ensureTurn(state, turnId ?? envelope.turnId ?? this.ids.next("turn"));
        turn.status = "running";
        turn.startedAt = turn.startedAt ?? new Date(envelope.ts).toISOString();
        if (!envelope.parentToolCallId) state.lastTurnStartedAt = turn.startedAt;
        if (!envelope.parentToolCallId) state.lastTurnStatus = undefined;
        state.activeTurnId = turn.id;
        state.status = "running";
        this.emit(state, mapping.kind, { event }, { ...meta2, turnId: turn.id });
        return;
      }
      case "agent_end":
      case "error": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (event.type === "error" && (!turn || !isActive(turn.status))) {
          // A non-terminal provider error is diagnostic only.
          this.emit(state, "turn.activity", { event }, meta2);
          return;
        }
        // A duplicate/late terminal must not settle a newer turn's approvals,
        // inputs or active items. Owner settlement can still retry the drain.
        if (turnId && (!turn || !isActive(turn.status) ||
            (state.activeTurnId !== undefined && state.activeTurnId !== turn.id))) {
          void this.drain(state.id);
          return;
        }
        this.closeTurn(state, turn, {
          status: event.type === "error" ? "failed" : meta.interrupted ? "interrupted" : "completed",
          endedAt: new Date(envelope.ts).toISOString(),
          ...(event.type === "error"
            ? {
                error: {
                  code: event.error.code,
                  message: event.error.message,
                  retriable: event.error.retriable ?? false,
                  traceId: event.error.traceId ?? "",
                },
              }
            : {}),
          kind: mapping.kind,
          payload: { event },
          meta: meta2,
        });
        return;
      }
      case "message_start":
      case "tool_start":
      case "compaction_start": {
        const item = this.itemFromEvent(event, envelope, turnId, "streaming", mapping.itemType!);
        state.activeItems.set(item.id, item);
        state.updatedActiveItemIds.delete(item.id);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        return;
      }
      case "message_update":
      case "tool_update": {
        const itemId = event.type === "message_update" ? event.message.id : event.toolCallId;
        const item = state.activeItems.get(itemId);
        if (item) {
          item.content =
            event.type === "message_update"
              ? applyMessageUpdate(item.content as UiMessage | undefined, event)
              : { ...(item.content as object), partialResult: event.partialResult };
          if (event.type === "message_update") state.updatedActiveItemIds.add(itemId);
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId, event }, meta2);
        return;
      }
      case "user_message_persisted": {
        const optimistic = state.activeItems.get(event.optimisticMessageId);
        if (!optimistic || optimistic.turnId !== turnId ||
            (optimistic.content as UiMessage)?.role !== "user" || event.message.role !== "user") return;
        state.activeItems.delete(event.optimisticMessageId);
        state.updatedActiveItemIds.delete(event.optimisticMessageId);
        this.emit(state, mapping.kind, { itemType: "message", itemId: event.message.id, event }, meta2);
        return;
      }
      case "message_end":
      case "tool_end":
      case "compaction_end": {
        if (event.type === "tool_end") {
          // Desktop answers bypass respondInput. Completion also covers an aborted ask.
          for (const { request, original } of state.pendingInputs.values()) {
            if (original.toolCallId !== event.toolCallId || (turnId && request.turnId && request.turnId !== turnId)) continue;
            this.finishInput(state, request, event.isError ? "canceled" : "resolved");
          }
        }
        const item = this.itemFromEvent(event, envelope, turnId, "completed", mapping.itemType!);
        if (event.type === "compaction_end") {
          for (const [id, active] of state.activeItems) {
            const content = active.content as { reason?: string; progress?: { id: string } };
            if (active.itemType === "compaction" && active.turnId === (turnId ?? "") && content.reason === event.reason &&
                (!event.progress?.id || !content.progress?.id || content.progress.id === event.progress.id)) {
              state.activeItems.delete(id);
              state.updatedActiveItemIds.delete(id);
            }
          }
        } else {
          state.activeItems.delete(item.id);
          state.updatedActiveItemIds.delete(item.id);
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        // A manual compaction occupies the runtime without a turn; let the
        // queue run once it ends.
        if (event.type === "compaction_end") void this.drain(state.id);
        return;
      }
      case "tool_permission_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        const child = Boolean(event.request.parentToolCallId || envelope.parentToolCallId);
        if (!child) {
          if (turn) turn.status = "waiting_approval";
          state.status = "waiting_permission";
        }
        const approval = this.approvals.fromToolPermission(event.request, {
          turnId: turn?.id ?? turnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
          allowSession: this.allowRemoteSessionGrants,
        });
        this.emit(state, "approval.requested", approval, meta2);
        return;
      }
      case "asktool_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_input";
        const request = this.inputFromAsktool(event.request, state, turn?.id ?? turnId ?? "", envelope);
        state.pendingInputs.set(request.id, { request, original: event.request });
        this.emit(state, "input.requested", request, meta2);
        return;
      }
      case "planning_state": {
        const planning: PlanningStateEvent = { ...event, sessionId: state.id };
        const authority = state.authoritativePlanning;
        if (authority && (planning.state !== authority.state || planning.proposalId !== authority.proposalId)) return;
        if (planning.proposalId && state.closedPlanIds.has(planning.proposalId) && planning.state === "awaiting_approval") return;
        state.planningState = planning.state;
        state.pendingPlanId = planning.state === "awaiting_approval" ? planning.proposalId : undefined;
        const approval = this.approvals.fromPlanningState(planning, {
          turnId: turnId ?? state.activeTurnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.policy.approvalLifetimeMs,
        });
        this.emit(state, "session.changed", { event: planning }, meta2);
        if (approval) this.emit(state, "approval.requested", approval, meta2);
        this.emitHostSessionChanged(state);
        // Approval execution has its own dispatcher. Do not race it by
        // draining ordinary input as soon as the durable approval commits.
        if (planning.state !== "awaiting_approval" && planning.action !== "approve" &&
            !(planning.state === "inactive" && planning.proposalId)) void this.drain(state.id);
        return;
      }
      case "status": {
        this.applyStatus(state, event.status);
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      }
      case "turn_start":
      case "turn_end":
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`unhandled agent event ${String((exhaustive as { type?: string }).type)}`);
      }
    }
  }

  /** Apply a durable host-core transition, even after the submitting turn or
   * broker request expired. Never infer approval from a runtime status frame. */
  syncPlanningState(event: PlanningStateEvent): void {
    const state = this.state(event.sessionId);
    const proposalId = event.proposalId ?? event.proposal?.id;
    const alreadyClosed = proposalId ? state.closedPlanIds.has(proposalId) : false;
    if (alreadyClosed && event.state === "awaiting_approval") return;
    if (proposalId && event.state !== "awaiting_approval") {
      state.closedPlanIds.add(proposalId);
      // A delayed resolution for an old proposal cannot unlock its replacement.
      if (state.pendingPlanId && state.pendingPlanId !== proposalId) return;
      if (alreadyClosed && state.authoritativePlanning?.proposalId !== proposalId) return;
    }
    const previousId = state.pendingPlanId;
    if (previousId && previousId !== proposalId) {
      state.closedPlanIds.add(previousId);
      this.settleApprovalExternally(previousId, { status: "canceled" });
    }
    const planning: PlanningStateEvent = {
      ...event,
      ...(event.proposal ? {
        title: event.proposal.title,
        question: event.proposal.question,
        artifact: event.proposal.artifact,
        version: event.proposal.version,
      } : {}),
      ...(proposalId ? { proposalId } : {}),
    };
    state.authoritativePlanning = planning;
    this.ingest({
      sessionId: state.id,
      ...(event.proposal?.turnId ? { turnId: event.proposal.turnId } : {}),
      ts: this.clock.now(),
      event: { type: "planning_state", ...planning },
    });
    if (proposalId && event.state !== "awaiting_approval") {
      this.settleApprovalExternally(proposalId, {
        status: event.action ? "resolved" : event.proposal?.status === "expired" ? "expired" : "canceled",
        decision: event.action,
        permissionMode: event.targetPermissionMode,
      });
    }
  }

  /** The local desktop settled an approval through its own card. */
  settleApprovalExternally(
    approvalId: string,
    outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: RacpPermissionMode; status?: RacpApprovalResult["status"] },
  ): RacpApprovalResult | null {
    const request = this.approvals.get(approvalId);
    if (!request) return null;
    const state = this.state(request.sessionId);
    const result = this.approvals.settle(approvalId, {
      status: outcome.status ?? "resolved",
      decision: outcome.decision,
      permissionMode: outcome.permissionMode,
      revision: state.revision + 1,
    });
    this.afterApproval(state, request.turnId);
    this.emit(state, "approval.resolved", result, { turnId: request.turnId });
    return result;
  }

  /** Announce a session the local user created, renamed, or archived. */
  publishSessionChange(kind: "session.created" | "session.changed" | "session.archived", summary: SessionSummary): void {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    if (summary.planningState) state.planningState = summary.planningState;
    if (kind !== "session.created") this.emit(state, "session.changed", { session: summary }, {});
    this.hub.publish({ scope: "host", sessionId: summary.id, revision: state.revision, kind, payload: { session: summary } });
  }

  /** Announce a host-level resource update such as assistant tasks, reminders, or settings. */
  publishHostChange(resource: string): void {
    this.hub.publish({ scope: "host", revision: 0, kind: "host.changed", payload: { resource } });
  }

  // -------------------------------------------------------------------------
  // RACP operations
  // -------------------------------------------------------------------------

  async attach(principal: Principal, params: AttachParams): Promise<AttachResult> {
    this.requireRole(principal, "session/attach");
    const summary = await this.requireSession(params.sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    await this.syncPendingApprovals(state);
    const role = params.role ?? highestRole(principal.roles);
    if (!principal.roles.includes(role) && !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", `principal does not hold the ${role} role`);
    }
    if (role === "controller" || role === "owner") {
      this.queue.resume(state.id);
      void this.drain(state.id);
    }
    const decision = this.hub.stream(state.id).replay(params.after);
    const replayComplete = decision.status !== "resync";
    const result: AttachResult = {
      session: this.toRacpSession(summary, state),
      role,
      replayComplete,
      ...(decision.status === "resync" ? { resyncReason: decision.reason } : {}),
    };
    if (params.includeSnapshot !== false) result.snapshot = await this.snapshot(state.id, summary, params.deferContextUsage);
    return result;
  }

  subscribe(principal: Principal, params: SubscribeParams, sink: SubscriptionSink): SubscribeResult {
    this.requireRole(principal, "events/subscribe");
    if (params.scope === "session") {
      const state = this.state(requireSessionId(params.sessionId));
      state.remoteSubscribers += 1;
      const wrapped: SubscriptionSink = {
        deliver: (envelope) => sink.deliver(envelope),
        close: (error, cursor) => {
          state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
          sink.close(error, cursor);
        },
      };
      const result = this.hub.subscribe(params, wrapped);
      // Ephemeral `item.delta` frames are not stored in the durable replay log.
      // Emit a synchronous catch-up snapshot for active streaming messages right
      // after registering the subscription so deltas arriving between
      // `session/attach` and `events/subscribe` are never lost.
      if (params.after && result.replayComplete && state.updatedActiveItemIds.size > 0) {
        const stream = this.hub.stream(state.id);
        for (const item of state.activeItems.values()) {
          if (item.itemType !== "message" || item.status !== "streaming" || !state.updatedActiveItemIds.has(item.id)) continue;
          const message = item.content as UiMessage;
          const payload = {
            itemType: "message" as const,
            itemId: item.id,
            event: { type: "message_update" as const, message },
          };
          const encoded = JSON.stringify(payload);
          if (!encoded || encoded.length > this.limits.maxFrameBytes) continue;
          wrapped.deliver({
            eventId: this.ids.next("evt"),
            scope: "session",
            sessionId: state.id,
            ...(item.turnId ? { turnId: item.turnId } : {}),
            revision: state.revision,
            epoch: stream.epoch,
            afterSequence: stream.lastSequence,
            kind: "item.delta",
            ...(message.parentToolCallId ? { parentToolCallId: message.parentToolCallId } : {}),
            ...(message.agentName ? { agentName: message.agentName } : {}),
            payload,
            occurredAt: new Date(this.clock.now()).toISOString(),
          });
        }
      }
      return result;
    }
    return this.hub.subscribe(params, sink);
  }

  unsubscribe(subscriptionId: string, sessionId?: string): boolean {
    const removed = this.hub.unsubscribe(subscriptionId);
    if (removed && sessionId) {
      const state = this.state(sessionId);
      state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
    }
    return removed;
  }

  ack(subscriptionId: string, sequence: number): void {
    this.hub.ack(subscriptionId, sequence);
  }

  async startTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    return this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params));
  }

  private async startTurnAdmitted(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    const summary = await this.requireSession(params.sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const inputHash = hashInput(params.input);
    const idempotencyKey = params.idempotencyKey ?? params.context.idempotencyKey;
    if (idempotencyKey) {
      const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
      if (remembered) {
        if (remembered.inputHash !== inputHash) {
          throw racpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input");
        }
        const turn = state.turns.get(remembered.turnId);
        if (turn) return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
      }
    }
    const expected = params.context.expectedRevision;
    if (typeof expected === "number" && expected !== state.revision) {
      throw racpError("CONFLICT", "expected session revision is stale", {
        details: { expectedRevision: expected, revision: state.revision },
      });
    }
    const effectivePermissionMode = effectiveRemotePermissionMode({
      sessionMode: summary.permissionMode,
      policy: this.policy,
      pairedDevice: principal.pairedDevice ?? false,
      approverOverride: principal.approverOverride ?? false,
    });
    const admission: RacpTurnAdmission = params.admission ?? "reject_if_busy";
    const busy = this.isBusy(state);
    let turn: TurnRecord;
    if (busy) {
      if (admission === "reject_if_busy") {
        throw racpError("AGENT_BUSY", "the session already has an active turn");
      }
      const record: QueuedTurnRecord = {
        id: this.ids.next("turn"),
        sessionId: state.id,
        principalSubject: principal.subject,
        content: params.input.text,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        inputHash,
        createdAt: this.clock.now(),
      };
      const local = this.localQueueAdmission;
      const position = await this.queue.push(record,
        local && principal === local.principal ? local.maxPerSession : undefined);
      turn = this.ensureTurn(state, record.id);
      turn.status = "queued";
      turn.admission = "queue";
      turn.queuePosition = position;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.notifyQueue(state.id);
    } else {
      const started = await this.runtime.prompt({
        sessionId: state.id,
        content: params.input.text,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        principal,
      });
      turn = this.ensureTurn(state, started.turnId);
      if (!isActive(turn.status)) turn.status = "running";
      turn.admission = admission;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      if (params.input.sessionMessageId) turn.sessionMessageId = params.input.sessionMessageId;
      state.activeTurnId = turn.id;
      state.status = "running";
    }
    if (idempotencyKey) this.rememberIdempotency(`${principal.subject}|${idempotencyKey}`, { turnId: turn.id, inputHash });
    return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
  }

  getTurn(turnId: string): RacpTurn {
    const state = this.stateForTurn(turnId);
    return this.toRacpTurn(state, state.turns.get(turnId)!);
  }

  async stopTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/stop");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelQueued(state, turn);
    if (isActive(turn.status)) await this.runtime.stop(state.id);
    return this.toRacpTurn(state, turn);
  }

  async interruptTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/interrupt");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelQueued(state, turn);
    if (isActive(turn.status)) await this.runtime.abort(state.id, turn.runtimeTurnId ?? turn.id);
    return this.toRacpTurn(state, turn);
  }

  /** Optional durable cancellation runs under receipt guards and admission.
   * It must delete the durable queue row and must not re-enter Host admission. */
  async cancelTurn(principal: Principal, turnId: string, removeDurably?: (record: QueuedTurnRecord) => Promise<void>): Promise<RacpTurn> {
    this.requireRole(principal, "turn/cancel");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (this.deliveredImmediate.has(turnId)) {
      throw racpError("CONFLICT", "input was already delivered; send now can only clean up its queue copy");
    }
    if (turn.status !== "queued") {
      if (turn.status === "canceled") return this.toRacpTurn(state, turn);
      throw racpError("CONFLICT", "only a queued turn can be canceled");
    }
    return this.cancelQueued(state, turn, false, removeDurably);
  }

  /** Remove a collaboration delivery from both the live and durable queue. */
  async cancelSessionMessage(principal: Principal, sessionId: string, messageId: string): Promise<boolean> {
    this.requireRole(principal, "turn/cancel");
    return this.withAdmission(sessionId, async () => {
      const queued = this.queue.list(sessionId).find((entry) => entry.sessionMessageId === messageId);
      if (queued) {
        const state = this.state(sessionId);
        await this.cancelQueued(state, this.ensureTurn(state, queued.id), true);
        return true;
      }
      const state = this.state(sessionId);
      const active = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
      if (active?.sessionMessageId === messageId && isActive(active.status)) {
        await this.runtime.abort(sessionId, active.runtimeTurnId ?? active.id);
        return true;
      }
      return false;
    });
  }

  /** Inject selected input into the observed turn. Admission preserves click FIFO
   * and excludes normal draining until acceptance and durable removal settle. */
  async sendQueuedNow(principal: Principal, turnId: string, expectedTurnId?: string | null): Promise<RacpTurn & { delivery: "steered" | "queued" | "started"; cleanupPending?: boolean }> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    const expected = expectedTurnId === undefined ? state.activeTurnId
      : expectedTurnId === null ? undefined : this.resolveTurnId(state, expectedTurnId);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      const result = (delivery: "steered" | "queued" | "started", cleanupPending = false) =>
        ({ ...this.toRacpTurn(state, turn), delivery, ...(cleanupPending ? { cleanupPending } : {}) });
      if (turn.status !== "queued") return result(this.deliveredImmediate.has(turnId) ? "steered" : "started");
      const record = this.queue.find(turnId);
      if (!record) return result("queued");
      if (!this.deliveredImmediate.has(turnId)) {
        if (state.planningState === "awaiting_approval") {
          throw racpError("CONFLICT", "resolve the pending plan before sending now");
        }
        const active = expected ? state.turns.get(expected) : undefined;
        const uncertainTarget = this.uncertainImmediate.get(turnId);
        const steer = this.runtime.steer?.bind(this.runtime);
        const canSteer = Boolean(
          steer && (
            Boolean(uncertainTarget) ||
            (
              active &&
              state.activeTurnId === expected &&
              isActive(active.status)
            )
          ),
        );
        // A stale renderer target is not permission to steer a newer turn. If
        // the session is already idle, release this row into the normal drain
        // so it starts a fresh turn instead of remaining stuck in the queue.
        if (!steer || !canSteer) {
          if (!this.isOccupied(state)) {
            await this.queue.promote(state.id, turnId);
            this.queue.resume(state.id);
            void this.drain(state.id);
            return result("started");
          }
          return result("queued");
        }
        if (record.sessionMessageId && active) {
          const rank = (mode: string) => mode === "auto" ? 2 : mode === "accept-edits" ? 1 : 0;
          if (rank(active.effectivePermissionMode) > rank(record.effectivePermissionMode)) {
            throw racpError("FORBIDDEN", "collaboration steering cannot widen the admitted permission ceiling");
          }
        }
        const target = uncertainTarget ?? active!.runtimeTurnId ?? active!.id;
        // Unknown transport outcomes are held until a same-ID receipt retry.
        this.uncertainImmediate.set(turnId, target);
        this.sendingImmediate.add(turnId);
        this.notifyQueue(state.id);
        let accepted: boolean;
        try {
          ({ accepted } = await steer({
            sessionId: state.id,
            turnId: target,
            content: record.content,
            ...(record.sessionMessageId
              ? { collaborationMessageId: record.sessionMessageId }
              : { sessionMessageId: record.userMessageId ?? record.id }),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            principal,
          }));
          this.uncertainImmediate.delete(turnId);
          if (accepted) this.deliveredImmediate.add(turnId);
        } finally {
          this.sendingImmediate.delete(turnId);
          this.notifyQueue(state.id);
        }
        if (!accepted) {
          void this.drain(state.id);
          return result("queued");
        }
      }
      // Acceptance is irrevocable. If persistence fails keep the original row
      // and receipt; retry only removal, never steering or a new prompt.
      try {
        await this.queue.remove(state.id, turnId);
      } catch {
        return result("steered", true);
      }
      this.markDeliveredIntoAnotherTurn(state, turnId);
      this.renumberQueue(state);
      this.notifyQueue(state.id);
      void this.drain(state.id);
      return result("steered");
    });
  }

  /** Promote a queued turn to the end of its session's priority block ("send now"). */
  async editQueuedTurn(principal: Principal, turnId: string, content: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/edit");
    const state = this.stateForTurn(turnId), turn = state.turns.get(turnId)!;
    await this.withAdmission(state.id, async () => {
      if (turn.status !== "queued" || this.deliveredImmediate.has(turnId) || this.uncertainImmediate.has(turnId)) throw racpError("CONFLICT", "only undelivered queued input can be edited");
      await this.queue.editText(state.id, turnId, content);
    });
    this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId });
    this.notifyQueue(state.id);
    return this.toRacpTurn(state, turn);
  }

  async prioritizeTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status !== "queued") {
      throw racpError("CONFLICT", "only a queued turn can be prioritized");
    }
    if (!(await this.queue.promote(state.id, turn.id))) {
      throw racpError("CONFLICT", "the turn is already prioritized");
    }
    this.afterQueueMove(state, turn.id);
    return this.toRacpTurn(state, turn);
  }

  /**
   * Swap a queued turn with its adjacent plain-queue neighbour. A promoted
   * entry, an entry already at that edge, or a missing entry is a no-op
   * (`moved: false`). Reordering uses the same controller permission as
   * prioritizing: RACP has no separate reorder operation.
   */
  async reorderTurn(
    principal: Principal,
    turnId: string,
    direction: QueueReorderDirection,
  ): Promise<{ moved: boolean }> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status !== "queued") {
      throw racpError("CONFLICT", "only a queued turn can be reordered");
    }
    if (!(await this.queue.reorder(state.id, turn.id, direction))) return { moved: false };
    this.afterQueueMove(state, turn.id);
    return { moved: true };
  }

  /** Publish one queue move and let an idle session drain the new head. */
  private afterQueueMove(state: SessionState, turnId: string): void {
    this.renumberQueue(state);
    const turn = state.turns.get(turnId);
    if (turn) {
      // Every observer needs all changed positions, not just the dragged row.
      for (const queued of this.queuedTurns(state.id)) {
        this.emit(state, "turn.queued", { turn: queued }, { turnId: queued.id });
      }
    }
    this.notifyQueue(state.id);
    this.queue.resume(state.id);
    void this.drain(state.id);
  }

  async respondApproval(principal: Principal, response: RacpApprovalResponse): Promise<RacpApprovalResult> {
    this.requireRole(principal, "approval/respond");
    const request = this.approvals.get(response.approvalId);
    const remembered = this.approvals.result(response.approvalId);
    if (!request && !remembered) throw racpError("NOT_FOUND", `approval ${response.approvalId} is not open`);
    const state = this.state((request ?? { sessionId: this.sessionOfResult(response.approvalId) }).sessionId);
    if (response.decision === "allow-session" && !this.allowRemoteSessionGrants && !principal.pairedDevice) {
      throw racpError("FORBIDDEN", "remote session grants are not allowed by Host policy");
    }
    const result = await this.approvals.resolve(response, principal, state.revision + 1);
    if (!result.alreadyResolved) {
      this.afterApproval(state, request?.turnId);
      this.emit(state, "approval.resolved", result, { turnId: request?.turnId });
    }
    return result;
  }

  async respondInput(principal: Principal, response: RacpInputResponse): Promise<{ inputId: string; status: "resolved" }> {
    this.requireRole(principal, "input/respond");
    let found: { state: SessionState; entry: { request: RacpInputRequest; original: AskToolRequest } } | undefined;
    for (const state of this.states.values()) {
      const entry = state.pendingInputs.get(response.inputId);
      if (entry) found = { state, entry };
    }
    if (!found) throw racpError("NOT_FOUND", `input request ${response.inputId} is not open`);
    const { state, entry } = found;
    if (response.answers.length !== entry.request.questions.length) {
      throw racpError("INVALID_ARGUMENT", "answers must match the number of questions");
    }
    await this.runtime.respondInput({
      requestId: entry.original.requestId,
      sessionId: entry.original.sessionId,
      answers: response.answers,
    });
    this.finishInput(state, entry.request, "resolved", principal.subject);
    return { inputId: response.inputId, status: "resolved" };
  }

  private finishInput(state: SessionState, request: RacpInputRequest, status: "resolved" | "canceled", by?: string): void {
    // tool_end or turn cancellation can win while the answer is in flight.
    if (state.pendingInputs.get(request.id)?.request !== request) return;
    state.pendingInputs.delete(request.id);
    const turn = state.turns.get(request.turnId);
    if (turn?.status === "waiting_input" && ![...state.pendingInputs.values()].some(entry => entry.request.turnId === turn.id)) {
      turn.status = "running";
    }
    this.emit(state, "input.resolved", { inputId: request.id, status, ...(by ? { by } : {}) }, { turnId: request.turnId });
  }

  async history(
    principal: Principal,
    params: { sessionId: string; projection?: "messages" | "usage"; beforeItemId?: string; beforeCursor?: string; limit?: number },
  ): Promise<Awaited<ReturnType<SessionPort["history"]>> & { revision: number }> {
    this.requireRole(principal, "session/history");
    const state = this.state(params.sessionId);
    const limit = Math.max(1, Math.min(params.limit ?? 100, 200));
    const page = await this.sessions.history(params.sessionId, {
      limit,
      ...(params.projection ? { projection: params.projection } : {}),
      ...(params.beforeItemId ? { beforeItemId: params.beforeItemId } : {}),
      ...(params.beforeCursor ? { beforeCursor: params.beforeCursor } : {}),
    });
    if (params.projection === "usage" && state.contextUsage) {
      return { ...page, contextUsage: { ...page.contextUsage, ...state.contextUsage }, revision: state.revision };
    }
    return { ...page, revision: state.revision };
  }

  async readMessageChunk(principal: Principal, params: { sessionId: string; messageId: string; offset?: number; limit?: number }): Promise<{ text: string; nextOffset?: number }> {
    this.requireRole(principal, "session/message/read");
    await this.requireSession(params.sessionId);
    if (!this.sessions.readMessageChunk) throw racpError("CAPABILITY_UNAVAILABLE", "message details are unavailable");
    return this.sessions.readMessageChunk(params.sessionId, params.messageId, params.offset ?? 0, Math.min(params.limit ?? 16_384, 16_384));
  }

  async snapshot(sessionId: string, summary?: SessionSummary, deferContextUsage = false): Promise<RacpSessionSnapshot> {
    const resolved = summary ?? (await this.requireSession(sessionId));
    const state = this.state(sessionId);
    const page = await this.sessions.history(sessionId, { limit: this.snapshotItems, ...(deferContextUsage ? { projection: "messages" as const } : {}) });
    const activeTurn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return {
      session: this.toRacpSession(resolved, state),
      ...(activeTurn ? { activeTurn: this.toRacpTurn(state, activeTurn) } : {}),
      queuedTurns: this.queue.list(sessionId).map((record) => this.toRacpTurn(state, this.ensureTurn(state, record.id))),
      ...(state.providerReconnect ? { providerReconnect: state.providerReconnect } : {}),
      ...(state.providerWaiting ? { providerWaiting: state.providerWaiting } : {}),
      ...(deferContextUsage && !page.contextUsage ? { contextUsageDeferred: true } : {}),
      ...((page.contextUsage || state.contextUsage) ? { contextUsage: { ...page.contextUsage, ...state.contextUsage } } : {}),
      items: page.items,
      activeItems: [...state.activeItems.values()],
      pendingApprovals: this.approvals.list(sessionId),
      pendingInputs: [...state.pendingInputs.values()].map((entry) => entry.request),
      hasMoreHistory: page.hasMore,
      ...(page.nextCursor ? { historyCursor: page.nextCursor } : {}),
      ...(page.historyTurns ? { historyTurns: page.historyTurns } : {}),
      cursor: this.hub.stream(sessionId).cursor(),
      revision: state.revision,
      generatedAt: new Date(this.clock.now()).toISOString(),
    };
  }

  pendingApprovals(sessionId?: string): RacpApprovalRequest[] {
    return this.approvals.list(sessionId);
  }

  /** The RACP view of a session the caller already fetched: its durable summary plus live state. */
  describeSession(summary: SessionSummary): RacpSession {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    return this.toRacpSession(summary, state);
  }

  queuedTurns(sessionId: string): RacpTurn[] {
    return this.queueEntries(sessionId).map((entry) => entry.turn);
  }

  /** Queued turns with their prompts, in delivery order. */
  queueEntries(sessionId: string): QueueEntryView[] {
    const state = this.state(sessionId);
    return this.queue.list(sessionId).map((record) => ({
      turn: this.toRacpTurn(state, this.ensureTurn(state, record.id)),
      content: record.content,
      ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
      ...(record.attachments ? { attachments: record.attachments } : {}),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
      queueStatus: this.sendingImmediate.has(record.id) ? "sending"
        : this.deliveredImmediate.has(record.id) ? "delivered"
        : this.uncertainImmediate.has(record.id) ? "ambiguous"
        : record.priority !== undefined ? "promoted" : "queued",
    }));
  }

  /**
   * Close one turn because its owner (Electron Main / the runtime) settled it.
   *
   * `ingest` only sees terminal *events*, and a real abort does not always
   * produce one that is allowed to land: Main drops a terminal event for a turn
   * it no longer owns (`isStaleTerminalEvent`), and the runtime need not emit one
   * at all. The Host would then keep the turn active and never release the queue
   * it holds, so the settlement itself closes the turn here. Idempotent: a turn
   * that is already terminal only retries the drain.
   */
  endTurn(
    sessionId: string,
    turnId: string,
    status: TurnRecord["status"],
    options: { error?: NonNullable<TurnRecord["error"]> } = {},
  ): void {
    const state = this.state(sessionId);
    const turn = state.turns.get(this.resolveTurnId(state, turnId));
    if (turn && isActive(turn.status)) {
      this.closeTurn(state, turn, {
        status,
        endedAt: new Date(this.clock.now()).toISOString(),
        ...(options.error ? { error: options.error } : {}),
        kind: turnEventKindForStatus(status),
        payload: {},
        meta: { turnId: turn.id },
      });
      return;
    }
    void this.drain(state.id);
  }

  /** A successful renderer prompt is explicit local authorization to resume
   * this session's restored queue, not a controller attach for every session.
   * Main calls this only after a positive ACK, never for internal/RACP starts.
   * Receipt uncertainty and pending plans remain fail-closed. */
  resumeQueueAfterLocalPrompt(principal: Principal, sessionId: string, turnId: string): void {
    if (principal !== this.localQueueAdmission?.principal) {
      throw racpError("FORBIDDEN", "only the trusted local prompt owner may resume the queue");
    }
    const state = this.state(sessionId);
    if (!turnId || !this.queue.isHeld(sessionId) ||
        state.planningState === "awaiting_approval" ||
        this.queue.list(sessionId).some((entry) =>
          this.deliveredImmediate.has(entry.id) || this.uncertainImmediate.has(entry.id))) return;
    // This ACK names an authoritative local turn, not a queue dispatch. A
    // still-unwinding held drain must not make it adopt the queue head via
    // resolveTurnId's early-event heuristic. Only established aliases apply.
    const id = this.runtimeAliases.get(turnId) ?? turnId;
    if (state.activeTurnId !== undefined && state.activeTurnId !== id) return;
    const existing = state.turns.get(id);
    if (existing && !isActive(existing.status) && existing.status !== "completed") return;
    // ACK may precede agent_start; reserve this identity before releasing held.
    // Conversely, a fast terminal may precede ACK: never resurrect that turn.
    if (!existing) {
      const turn = this.ensureTurn(state, id);
      turn.status = "running";
      state.activeTurnId = id;
      state.status = "running";
    }
    this.queue.resume(sessionId);
    void this.drain(sessionId);
  }

  /** Let the queue of an idle session run, e.g. after the runtime became free. */
  kick(sessionId: string): void {
    void this.drain(sessionId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Apply one terminal turn state, release everything that turn held, publish
   * it, and let the queue run. Both entry points — a terminal runtime event and
   * a settlement reported by the turn's owner — funnel through here.
   */
  private closeTurn(
    state: SessionState,
    turn: TurnRecord | undefined,
    outcome: {
      status: TurnRecord["status"];
      endedAt: string;
      error?: NonNullable<TurnRecord["error"]>;
      kind: Parameters<EventHub["publish"]>[0]["kind"];
      payload: Record<string, unknown>;
      meta: { turnId?: string; parentToolCallId?: string; agentName?: string };
    },
  ): void {
    if (turn) {
      turn.status = outcome.status;
      turn.endedAt = outcome.endedAt;
      if (outcome.error) turn.error = outcome.error;
    }
    if (turn === undefined || state.activeTurnId === turn.id) {
      state.activeTurnId = undefined;
    }
    state.activeItems.clear();
    state.updatedActiveItemIds.clear();
    state.providerReconnect = undefined;
    state.providerWaiting = undefined;
    state.status = "idle";
    state.lastTurnStatus = outcome.status === "completed" || outcome.status === "failed" ||
      outcome.status === "canceled" || outcome.status === "interrupted" ? outcome.status : undefined;
    for (const closed of this.approvals.cancelRootApprovals(state.id, state.revision + 1)) {
      this.emit(state, "approval.resolved", closed, outcome.meta);
    }
    for (const [inputId] of state.pendingInputs) {
      state.pendingInputs.delete(inputId);
      this.emit(state, "input.resolved", { inputId, status: "canceled" }, outcome.meta);
    }
    this.emit(state, outcome.kind, outcome.payload, outcome.meta);
    this.emitSessionChanged(state);
    void this.drain(state.id);
  }

  private notifyQueue(sessionId: string, dispatch?: AgentQueueChangedEvent["dispatch"]): void {
    const state = this.state(sessionId);
    // Desktop IPC mutations must reach the selected remote session as well.
    this.emit(state, "session.changed", {
      sessionId,
      queuedTurns: this.queuedTurns(sessionId).map(({ queuedInput: _input, ...turn }) => turn),
    }, {});
    try {
      this.onQueueChange?.(sessionId, this.queueEntries(sessionId), dispatch);
    } catch {
      // A listener failure must not affect the queue.
    }
  }

  private async drainAdmitted(sessionId: string): Promise<void> {
      while (true) {
        const state = this.state(sessionId);
        if (this.queue.isHeld(sessionId) || this.isOccupied(state)) return;
        const legacyContinue = this.queue.peek(sessionId);
        if (legacyContinue && isLegacyContinuePrompt(legacyContinue)) {
          await this.queue.remove(sessionId, legacyContinue.id);
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
          continue;
        }
        const record = await this.queue.shift(sessionId);
        if (!record) return;
        const turn = this.ensureTurn(state, record.id);
        const dispatch = { turnId: turn.id };
        this.dispatchingQueued.set(sessionId, dispatch);
        const entry: QueuedTurnSummary = {
          id: record.id, sessionId, content: record.content,
          userMessageId: record.userMessageId ?? record.sessionMessageId ?? record.id,
          ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
          ...(record.attachments ? { attachments: record.attachments } : {}),
          position: 0, createdAt: new Date(this.clock.now()).toISOString(),
        };
        this.renumberQueue(state);
        // Paint only after durable dequeue, before runtime preparation/history I/O.
        this.notifyQueue(sessionId, { status: "starting", entry });
        try {
          const started = await this.runtime.prompt({
            sessionId,
            content: record.content,
            ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
            ...(record.sessionMessageId ? {} : { userMessageId: entry.userMessageId }),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            effectivePermissionMode: record.effectivePermissionMode,
            ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
            principal: { subject: record.principalSubject, roles: ["controller"] },
          });
          this.notifyQueue(sessionId, { status: "accepted", entry });
          turn.runtimeTurnId = started.turnId;
          this.runtimeAliases.set(started.turnId, turn.id);
          // A fast agent_start + terminal can both precede prompt's ACK.
          // The terminal is authoritative; never resurrect completed work.
          if (turn.endedAt !== undefined) continue;
          if (!isActive(turn.status)) turn.status = "running";
          turn.queuePosition = undefined;
          turn.startedAt = turn.startedAt ?? new Date(this.clock.now()).toISOString();
          state.lastTurnStartedAt = turn.startedAt;
          state.lastTurnStatus = undefined;
          state.activeTurnId = turn.id;
          state.status = "running";
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
          // Every queued record, including promoted records, owns its own
          // execution turn. Only an explicit Send-now request that observed a
          // live turn may use RuntimePort.steer above.
          return;
        } catch (error) {
          turn.status = "failed";
          turn.endedAt = new Date(this.clock.now()).toISOString();
          turn.error = {
            code: (error as { code?: string }).code ?? "INTERNAL",
            message: error instanceof Error ? error.message : String(error),
            retriable: false,
            traceId: "",
          };
          this.notifyQueue(sessionId, { status: "failed", entry, error: turn.error.message });
          this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
        } finally {
          if (this.dispatchingQueued.get(sessionId) === dispatch) this.dispatchingQueued.delete(sessionId);
        }
      }
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) {
      // The pass already running may have decided to stop before this request
      // arrived — the session was still busy, or the queue had not been written
      // yet. Dropping the request here is what strands a queue, so remember it
      // and let the running pass take another look before it finishes.
      this.drainPending.add(sessionId);
      return;
    }
    this.draining.add(sessionId);
    try {
      do {
        this.drainPending.delete(sessionId);
        await this.withAdmission(sessionId, () => this.drainAdmitted(sessionId));
      } while (this.drainPending.has(sessionId));
    } finally {
      this.draining.delete(sessionId);
    }
  }


  /**
   * An injected entry never runs its own turn: its input was delivered into the
   * turn that was already running, and the transcript rows come from that turn's
   * steering messages. Its RACP turn is canceled so no client is left believing a
   * queued turn is still waiting.
   */
  private markDeliveredIntoAnotherTurn(state: SessionState, turnId: string): void {
    const turn = state.turns.get(turnId);
    // A delivered entry is queued, not active: it never occupied the session, so
    // the check is "not already terminal" rather than `isActive`.
    if (!turn || isTerminal(turn.status)) return;
    turn.status = "canceled";
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
  }

  /** Keep busy checks and queue writes atomic across concurrent senders. */
  private async withAdmission<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissions.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.admissions.set(sessionId, settled);
    try {
      return await result;
    } finally {
      if (this.admissions.get(sessionId) === settled) this.admissions.delete(sessionId);
    }
  }

  private async cancelQueued(state: SessionState, turn: TurnRecord, admitted = false, removeDurably?: (record: QueuedTurnRecord) => Promise<void>): Promise<RacpTurn> {
    // Priority alone is not delivery. Only receipts/in-flight IO forbid retracting.
    if (this.uncertainImmediate.has(turn.id) || this.deliveredImmediate.has(turn.id)) {
      throw racpError("CONFLICT", "delivery is in flight, unconfirmed or already accepted; retry send now to reconcile");
    }
    if (!admitted) return this.withAdmission(state.id, () => this.cancelQueued(state, turn, true, removeDurably));
    // The row may have started while waiting for admission; never abort it.
    if (turn.status !== "queued") {
      throw racpError("CONFLICT", "only an undelivered queued turn can be canceled");
    }
    const removed = await this.queue.remove(state.id, turn.id, removeDurably);
    if (removed || turn.status === "queued") {
      turn.status = "canceled";
      turn.queuePosition = undefined;
      turn.endedAt = new Date(this.clock.now()).toISOString();
      this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.renumberQueue(state);
      this.notifyQueue(state.id);
    }
    return this.toRacpTurn(state, turn);
  }

  private renumberQueue(state: SessionState): void {
    this.queue.list(state.id).forEach((record, index) => {
      const turn = state.turns.get(record.id);
      if (turn) turn.queuePosition = index + 1;
    });
  }

  private afterApproval(state: SessionState, turnId: string | undefined): void {
    const turn = turnId ? state.turns.get(turnId) : undefined;
    const rootApprovals = this.approvals.list(state.id)
      .filter((approval) => !approval.parentToolCallId).length;
    if (turn && turn.status === "waiting_approval" && rootApprovals === 0) {
      turn.status = "running";
    }
    if (state.status === "waiting_permission" && rootApprovals === 0) {
      state.status = state.activeTurnId ? "running" : "idle";
    }
  }

  private async syncPendingApprovals(state: SessionState): Promise<void> {
    await this.approvals.syncPendingTools(state.id, {
      turnId: state.activeTurnId ?? "",
      revision: state.revision,
      lifetimeMs: this.approvalLifetime(state),
      allowSession: this.allowRemoteSessionGrants,
    });
  }

  private approvalLifetime(state: SessionState): number {
    return state.remoteSubscribers > 0 ? this.policy.approvalLifetimeMs : this.localApprovalLifetimeMs;
  }

  private applyStatus(state: SessionState, status: AgentStatus): void {
    const previous = state.contextUsage;
    const epoch = status.contextGeneration ?? previous?.contextGeneration ?? 0;
    if (epoch >= (previous?.contextGeneration ?? 0)) {
      const tokens = status.contextTokens ?? status.contextDiagnostics?.durableTokens;
      const fresh = epoch > (previous?.contextGeneration ?? 0);
      state.contextUsage = {
        ...(fresh ? {} : previous), contextGeneration: epoch,
        ...(typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? { contextTokens: tokens } : {}),
        ...(typeof status.contextWindow === "number" && status.contextWindow > 0 ? { contextWindow: status.contextWindow } : {}),
      };
    }
    if (status.isRunning) {
      state.status = status.pendingToolConfirmations > 0 ? "waiting_permission" : "running";
    } else if (state.status === "running" || state.status === "waiting_permission") {
      state.status = "idle";
    }
    if (status.planningState && !state.authoritativePlanning) state.planningState = status.planningState;
  }

  private emit(
    state: SessionState,
    kind: Parameters<EventHub["publish"]>[0]["kind"],
    payload: unknown,
    meta: { turnId?: string; parentToolCallId?: string; agentName?: string },
  ): void {
    const durable = racpDurable(kind);
    if (durable) state.revision += 1;
    this.hub.publish({
      scope: "session",
      sessionId: state.id,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      revision: state.revision,
      kind,
      ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
      ...(meta.agentName ? { agentName: meta.agentName } : {}),
      payload: this.boundPayload(payload),
    });
  }

  private emitSessionChanged(state: SessionState): void {
    this.emit(state, "session.changed", { sessionId: state.id, status: state.status, planningState: state.planningState }, {});
    this.emitHostSessionChanged(state);
  }

  private emitHostSessionChanged(state: SessionState): void {
    this.hub.publish({
      scope: "host",
      sessionId: state.id,
      revision: state.revision,
      kind: "session.changed",
      payload: { sessionId: state.id, status: state.status, planningState: state.planningState },
    });
  }

  private boundPayload(payload: unknown): unknown {
    if (deltaStreamPayloadFits(payload, this.limits.maxFrameBytes)) return payload;
    const encoded = JSON.stringify(payload);
    if (encoded === undefined || encoded.length <= this.limits.maxFrameBytes) return payload;
    const record = (payload ?? {}) as { event?: { type?: string }; itemId?: string; itemType?: string };
    return {
      truncated: true,
      ...(record.itemType ? { itemType: record.itemType } : {}),
      ...(record.itemId ? { itemId: record.itemId } : {}),
      event: record.event ? { type: record.event.type } : undefined,
      preview: encoded.slice(0, 2_000),
    };
  }

  private itemFromEvent(
    event: AgentEvent,
    envelope: AgentEventEnvelope,
    turnId: string | undefined,
    status: "streaming" | "completed",
    itemType: RacpItemType,
  ): RacpItemSummary {
    let id: string;
    let content: unknown;
    switch (event.type) {
      case "message_start":
      case "message_end":
        id = event.message.id;
        content = event.message;
        break;
      case "tool_start":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
        break;
      case "tool_end":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, result: event.result, isError: event.isError ?? false };
        break;
      case "compaction_start":
        id = `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason, background: event.background === true, progress: event.progress };
        break;
      case "compaction_end":
        id = event.mark?.id ?? `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason, ok: event.ok, mark: event.mark };
        break;
      default:
        id = this.ids.next("item");
        content = event;
    }
    return {
      id,
      turnId: turnId ?? "",
      itemType,
      status,
      createdAt: new Date(envelope.ts).toISOString(),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      content,
    };
  }

  private inputFromAsktool(
    request: AskToolRequest,
    state: SessionState,
    turnId: string,
    envelope: AgentEventEnvelope,
  ): RacpInputRequest {
    return {
      id: request.requestId,
      sessionId: state.id,
      turnId,
      // RACP v1 requires a string. A pending ask has no wall-clock deadline.
      expiresAt: "",
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      questions: request.questions.map((question, index) => ({
        id: `${request.requestId}:${index}`,
        question: question.question,
        options: question.options,
        multiSelect: question.multiSelect ?? false,
      })),
    };
  }

  private catalogueActivity(state: SessionState): RacpSession["activity"] {
    if (state.providerReconnect) return { kind: "provider", phase: "retrying", ...state.providerReconnect };
    if (state.providerWaiting) return { kind: "provider", phase: "waiting-model", ...state.providerWaiting };
    return state.activity;
  }

  private toRacpSession(summary: SessionSummary, state: SessionState): RacpSession {
    return {
      id: summary.id,
      title: summary.title,
      ...(summary.personalAssistant ? { personalAssistant: true } : {}),
      ...(summary.projectId ? { projectId: summary.projectId } : {}),
      ...(summary.workspaceLabel ? { workspaceLabel: summary.workspaceLabel } : {}),
      ...(summary.providerId ? { providerId: summary.providerId } : {}),
      ...(summary.modelId ? { modelId: summary.modelId } : {}),
      ...(summary.thinkingLevel ? { thinkingLevel: summary.thinkingLevel } : {}),
      mode: summary.mode,
      status: state.status,
      planningState: state.planningState,
      permissionMode: summary.permissionMode,
      ...(state.activeTurnId ? { activeTurnId: state.activeTurnId } : {}),
      queuedTurnIds: this.queue.list(summary.id).map((record) => record.id),
      revision: state.revision,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      ...(state.lastTurnStartedAt ? { lastTurnStartedAt: state.lastTurnStartedAt } : {}),
      ...(state.lastTurnStatus ? { lastTurnStatus: state.lastTurnStatus } : {}),
      ...(this.catalogueActivity(state) ? { activity: this.catalogueActivity(state) } : {}),
    };
  }

  private toRacpTurn(state: SessionState, turn: TurnRecord): RacpTurn {
    const position = turn.status === "queued" ? this.queue.position(state.id, turn.id) : undefined;
    const queued = this.queue.find(turn.id);
    const sessionMessageId = turn.sessionMessageId ?? queued?.sessionMessageId;
    const idempotencyKey = turn.idempotencyKey ?? queued?.idempotencyKey;
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      historyTurnId: turn.runtimeTurnId ?? turn.id,
      status: turn.status,
      admission: turn.admission,
      ...(position ? { queuePosition: position } : {}),
      ...(sessionMessageId ? { sessionMessageId } : {}),
      ...(turn.status === "queued" && queued && !sessionMessageId ? {
        queuedInput: { text: queued.content, attachmentNames: (queued.attachments ?? []).map((attachment) => attachment.name) },
      } : {}),
      effectivePermissionMode: turn.effectivePermissionMode,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  private ensureTurn(state: SessionState, turnId: string): TurnRecord {
    let turn = state.turns.get(turnId);
    if (!turn) {
      turn = {
        id: turnId,
        sessionId: state.id,
        status: "queued",
        admission: "reject_if_busy",
        effectivePermissionMode: state.permissionMode,
      };
      state.turns.set(turnId, turn);
      this.turnIndex.set(turnId, state.id);
      while (state.turns.size > MAX_TURNS_PER_SESSION) {
        const oldest = state.turns.keys().next().value;
        if (oldest === undefined || oldest === state.activeTurnId) break;
        state.turns.delete(oldest);
        this.turnIndex.delete(oldest);
      }
    }
    return turn;
  }

  private resolveTurnId(state: SessionState, runtimeTurnId: string, adoptDispatch = false): string {
    const alias = this.runtimeAliases.get(runtimeTurnId);
    if (alias) return alias;
    // shift() has already removed the dispatched record. The current queue
    // head is the NEXT task, so it must never adopt this runtime identity.
    const dispatch = this.dispatchingQueued.get(state.id);
    if (adoptDispatch && dispatch && !dispatch.runtimeTurnId && !state.turns.has(runtimeTurnId)) {
      dispatch.runtimeTurnId = runtimeTurnId;
      this.runtimeAliases.set(runtimeTurnId, dispatch.turnId);
      const turn = state.turns.get(dispatch.turnId);
      if (turn) turn.runtimeTurnId = runtimeTurnId;
      return dispatch.turnId;
    }
    return runtimeTurnId;
  }

  private stateForTurn(turnId: string): SessionState {
    const sessionId = this.turnIndex.get(turnId);
    if (!sessionId) throw racpError("NOT_FOUND", `turn ${turnId} is unknown`);
    return this.state(sessionId);
  }

  private sessionOfResult(approvalId: string): string {
    for (const state of this.states.values()) {
      if (this.approvals.result(approvalId) && state.turns.size >= 0) return state.id;
    }
    throw racpError("NOT_FOUND", `approval ${approvalId} is unknown`);
  }

  private isBusy(state: SessionState): boolean {
    return this.isOccupied(state) || this.queue.size(state.id) > 0;
  }

  /** The session cannot start a turn right now, queue aside. */
  private isOccupied(state: SessionState): boolean {
    return (
      this.queue.list(state.id).some((entry) => this.deliveredImmediate.has(entry.id) || this.uncertainImmediate.has(entry.id)) || this.hasActiveTurn(state) ||
      state.planningState === "awaiting_approval" ||
      (this.runtime.isBusy?.(state.id) ?? false)
    );
  }

  private hasActiveTurn(state: SessionState): boolean {
    const turn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return Boolean(turn && isActive(turn.status));
  }

  private rememberIdempotency(key: string, entry: IdempotencyEntry): void {
    this.idempotency.set(key, entry);
    while (this.idempotency.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest === undefined) break;
      this.idempotency.delete(oldest);
    }
  }

  private requireRole(principal: Principal, operation: RacpOperation): void {
    if (!rolesAllowOperation(principal.roles, operation)) {
      throw racpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
  }

  private async requireSession(sessionId: string): Promise<SessionSummary> {
    const summary = await this.sessions.get(sessionId);
    if (!summary) throw racpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return summary;
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        id: sessionId,
        revision: 0,
        status: "idle",
        planningState: "inactive",
        closedPlanIds: new Set(),
        permissionMode: "ask",
        turns: new Map(),
        activeItems: new Map(),
        updatedActiveItemIds: new Set(),
        pendingInputs: new Map(),
        remoteSubscribers: 0,
      };
      this.states.set(sessionId, state);
    }
    return state;
  }
}

function isActive(status: RacpTurn["status"]): boolean {
  return RACP_ACTIVE_TURN_STATUSES.includes(status);
}

/** A turn that can no longer change: canceled or settled by its own run. */
function isTerminal(status: TurnRecord["status"]): boolean {
  return !isActive(status) && status !== "queued";
}

/** The RACP event kind that publishes one terminal turn state. */
function turnEventKindForStatus(
  status: RacpTurn["status"],
): Parameters<EventHub["publish"]>[0]["kind"] {
  switch (status) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return "turn.interrupted";
    case "canceled":
      return "turn.canceled";
    default:
      throw new Error(`turn status ${status} is not terminal`);
  }
}

function racpDurable(kind: Parameters<EventHub["publish"]>[0]["kind"]): boolean {
  return kind !== "turn.activity" && kind !== "item.delta" && kind !== "tool.progress" && kind !== "terminal.output";
}

function highestRole(roles: RacpRole[]): RacpRole {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("controller")) return "controller";
  if (roles.includes("approver")) return "approver";
  return "viewer";
}

function requireSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw racpError("INVALID_ARGUMENT", "sessionId is required");
  return sessionId;
}

/** Small stable hash so a reused idempotency key with other input is detected. */
export function hashInput(input: StartTurnParams["input"]): string {
  const encoded = JSON.stringify({
    text: input.text,
    attachments: input.attachments ?? [],
    ...(input.sessionMessageId ? { sessionMessageId: input.sessionMessageId } : {}),
  });
  let hash = 5381;
  for (let index = 0; index < encoded.length; index += 1) {
    hash = ((hash << 5) + hash + encoded.charCodeAt(index)) | 0;
  }
  return `${encoded.length}:${(hash >>> 0).toString(16)}`;
}
