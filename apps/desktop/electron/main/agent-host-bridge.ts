import {
  AgentHost,
  RacpError,
  type ApprovalPort,
  type Principal,
  type QueueEntryView,
  type RuntimePort,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "@asterdesk/agent-host";
import {
  createHostQueueStore,
  createHostSessionPort,
  listPendingToolRequests,
} from "@asterdesk/host-runtime";
import type {
  AgentEventEnvelope,
  AgentPromptRequest,
  AgentQueueChangedEvent,
  AgentQueuePushRequest,
  AskToolResolution,
  PlanningStateEvent,
  QueuedTurnSummary,
  RacpApprovalResult,
  RacpPermissionMode,
} from "@asterdesk/shared";
import { IPC, isGlobalPermissionMode } from "@asterdesk/shared";
import { SteeringNotDispatchedError } from "./steering-not-dispatched-error";
import { markRemoteOwnerInput } from "./runtime/owner-input-provenance";

type IpcInvoke = (channel: string, args: readonly unknown[]) => Promise<unknown>;

/**
 * Rank the three permission modes on a permissive scale so a "narrower"
 * per-turn ceiling can be recognised. `ask` (0) is most restrictive; `auto`
 * (2) is most permissive. A ceiling that lowers rank narrows; one that
 * raises rank widens (an escalation the runtime must refuse).
 */
const PERMISSION_MODE_RANK: Record<RacpPermissionMode, number> = {
  ask: 0,
  "accept-edits": 1,
  auto: 2,
};

function isWidening(session: RacpPermissionMode, effective: RacpPermissionMode): boolean {
  return PERMISSION_MODE_RANK[effective] > PERMISSION_MODE_RANK[session];
}

type HostLike = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

export type AgentHostBridgeOptions = {
  mobilePrediction?: (sessionId: string, turnId?: string) => Promise<string | null | undefined>;
  assistantController?: ReturnType<typeof import("./services/assistant-controller").createAssistantController>;
  invoke: IpcInvoke;
  channels: typeof IPC.invoke;
  getHost: () => HostLike | null;
  /** Runtime-side busy state the event stream cannot see (active turn map,
   * manual compaction). */
  isSessionBusy?: (sessionId: string) => boolean;
  /** Renderer fan-out for queue changes (`agent/event/queueChanged`). */
  onQueueChange?: (event: AgentQueueChangedEvent) => void;
  /** Renderer fan-out for remote session metadata changes (`session/event/changed`). */
  onSessionsChange?: (event: { reason: string }) => void;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

/** The local desktop: the SSH-paired owner device of its own Host. */
export const DESKTOP_PRINCIPAL: Principal = {
  subject: "desktop",
  roles: ["owner"],
  pairedDevice: true,
};

/**
 * Electron Main's adapter around the headless Agent Host module (rollout R1,
 * D374/D375). The module wraps the existing registered IPC handlers through
 * `invokeIpc` rather than the renderer, `host.proxy`, or host-core RPC, so the
 * local permission and persistence behavior is reused unchanged. Later steps
 * move handler logic into the module; the wire contract does not change.
 */
export function createAgentHostBridge(options: AgentHostBridgeOptions) {
  const abortingSessions = new Set<string>();
  const resolvingViaModule = new Set<string>();

  const requireHost = (): HostLike => {
    const host = options.getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
    return host;
  };

  const runtime: RuntimePort = {
    async prompt(request: TurnStartRequest) {
      try {
        const summary = await sessions.get(request.sessionId);
        // A per-turn ceiling that would WIDEN the session's stored mode is a
        // real escalation attempt — e.g. a remote viewer whose principal is
        // subject to `remoteMaxPermissionMode: "ask"` should never be able to
        // run a turn at `auto`. Refuse before the sidecar sees the request.
        //
        // A NARROWER ceiling (or the same mode) is safe to accept: it can only
        // reduce what the turn is allowed to do. The runtime still uses the
        // session's stored mode when it enforces tool decisions, so a narrower
        // request is not yet honoured turn-locally — that is the R1 leftover
        // waiting on host-core to accept a `permissionMode` override on
        // `session.beginTurn`. We plumb the parameter end-to-end anyway so the
        // enforcement gate can flip on without another wire change.
        if (
          summary &&
          summary.permissionMode !== request.effectivePermissionMode &&
          isWidening(summary.permissionMode, request.effectivePermissionMode)
        ) {
          throw new RacpError(
            "FORBIDDEN",
            "the local runtime cannot widen the per-turn permission ceiling",
            {
              details: {
                sessionPermissionMode: summary.permissionMode,
                effectivePermissionMode: request.effectivePermissionMode,
              },
            },
          );
        }
        const permissionModeOverride =
          summary && summary.permissionMode !== request.effectivePermissionMode
            ? request.effectivePermissionMode
            : undefined;
        const prompt: AgentPromptRequest = {
          sessionId: request.sessionId,
          content: request.content,
          ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
          ...(request.userMessageId && !request.sessionMessageId ? { messageId: request.userMessageId } : {}),
          ...(request.attachments ? { attachments: request.attachments } : {}),
          ...(permissionModeOverride ? { permissionMode: permissionModeOverride } : {}),
        };
        markRemoteOwnerInput(prompt, request.principal);
        const result = (await options.invoke(options.channels.agentPrompt, [prompt])) as { accepted?: boolean; turnId: string };
        return { turnId: result.turnId };
      } catch (error) {
        if (request.sessionMessageId) {
          try {
            await requireHost().call("session.collaboration.fail", {
              messageId: request.sessionMessageId,
              error: error instanceof Error ? error.message : String(error),
            });
          } catch (persistenceError) {
            options.log("warn", "collaboration dispatch failure persistence failed", {
              sessionId: request.sessionId,
              messageId: request.sessionMessageId,
              error: String(persistenceError),
            });
          }
        }
        throw error;
      }
    },
    /**
     * Deliver one more user message into a running turn (`send now` keeps the
     * promoted messages adjacent). This is the same channel the Composer's
     * Alt+Enter uses, so admission, attachments, and persistence are unchanged.
     */
    async steer(request: TurnSteerRequest) {
      try {
        const result = (await options.invoke(options.channels.agentSteer, [
          {
            sessionId: request.sessionId,
            expectedTurnId: request.turnId,
            content: request.content,
            ...(request.collaborationMessageId
              ? { sessionMessageId: request.collaborationMessageId }
              : request.sessionMessageId ? { messageId: request.sessionMessageId } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
          },
        ])) as { accepted?: boolean } | undefined;
        if (!result || typeof result.accepted !== "boolean") throw new Error("Missing steering acknowledgement");
        return { accepted: result.accepted };
      } catch (error) {
        options.log("warn", "agent host steer failed", {
          sessionId: request.sessionId,
          turnId: request.turnId,
          error: String(error),
        });
        // Only the IPC preparation boundary can prove a pre-dispatch refusal.
        // A matching domain code from receipt lookup or dispatch is not proof.
        if (error instanceof SteeringNotDispatchedError) return { accepted: false };
        // Sidecar RPC errors carry the domain code under data, while their
        // top-level code is numeric JSON-RPC. A definite refusal must release
        // the queue's uncertain receipt; transport failures must retain it.
        const failure = error as {
          errorCode?: unknown;
          code?: unknown;
          data?: { errorCode?: unknown };
        } | null | undefined;
        const code = failure?.errorCode ?? failure?.data?.errorCode ?? failure?.code;
        if (code === "TURN_NOT_FOUND") return { accepted: false };
        throw error;
      }
    },
    async stop(sessionId: string) {
      const result = (await options.invoke(options.channels.agentStop, [{ sessionId }])) as
        | { requested?: boolean }
        | undefined;
      return { requested: result?.requested ?? true };
    },
    async abort(sessionId: string, turnId?: string) {
      abortingSessions.add(sessionId);
      try {
        const result = await options.invoke(options.channels.agentAbort, [{ sessionId, ...(turnId ? { turnId } : {}) }]) as { aborted?: boolean } | undefined;
        if (result?.aborted === false) abortingSessions.delete(sessionId);
      } catch (error) {
        abortingSessions.delete(sessionId);
        throw error;
      }
    },
    async respondInput(resolution: AskToolResolution) {
      await options.invoke(options.channels.askToolResolve, [resolution]);
    },
    isBusy(sessionId: string) {
      return options.isSessionBusy?.(sessionId) ?? false;
    },
  };

  const approvals: ApprovalPort = {
    async resolveTool(requestId, decision) {
      resolvingViaModule.add(requestId);
      try {
        await options.invoke(options.channels.toolResolvePermission, [{ requestId, decision }]);
      } finally {
        resolvingViaModule.delete(requestId);
      }
    },
    async resolveContract(input) {
      // The plans.resolve handler needs the submitting turn and tool call,
      // which only the host's pending proposal row carries.
      const host = requireHost();
      const pending = await host.call<{ plans?: Array<{ id: string; turnId?: string; toolCallId?: string }> }>(
        "plans.pending",
        { sessionId: input.sessionId },
      );
      const proposal = (pending.plans ?? []).find((candidate) => candidate.id === input.proposalId);
      if (!proposal) throw new RacpError("NOT_FOUND", `proposal ${input.proposalId} is not pending`);
      resolvingViaModule.add(input.proposalId);
      try {
        await options.invoke(options.channels.plansResolve, [
          {
            proposalId: input.proposalId,
            sessionId: input.sessionId,
            turnId: proposal.turnId ?? "",
            toolCallId: proposal.toolCallId ?? "",
            action: input.action,
            ...(input.version !== undefined ? { version: input.version } : {}),
            ...(input.permissionMode ? { targetPermissionMode: input.permissionMode } : {}),
          },
        ]);
      } finally {
        resolvingViaModule.delete(input.proposalId);
      }
    },
    listPendingTools: (sessionId) => listPendingToolRequests(options.getHost, sessionId),
  };

  // Session reads and the persisted turn queue (schema v15, ADR 0213) go
  // straight to host-core; the same ports serve the headless Host.
  const sessions = createHostSessionPort(options.getHost);
  const queueStore = createHostQueueStore(options.getHost, 100);

  const agentHost = new AgentHost({
    runtime,
    sessions,
    approvals,
    queueStore,
    localQueueAdmission: { principal: DESKTOP_PRINCIPAL, maxPerSession: 100 },
    onQueueChange: (sessionId, entries, dispatch) => {
      options.onQueueChange?.({ sessionId, entries: entries.map(toQueueSummary), ...(dispatch ? { dispatch } : {}) });
    },
  });

  /** The desktop's queue operations, all under the owner principal. */
  const queue = {
    async push(request: AgentQueuePushRequest): Promise<QueuedTurnSummary> {
      const result = await forIpc(() =>
        agentHost.startTurn(DESKTOP_PRINCIPAL, {
          sessionId: request.sessionId,
          admission: "queue",
          ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          input: {
            text: request.content,
            ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
            ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
          },
          context: { requestId: `desktop-queue-${Date.now().toString(36)}` },
        }),
      );
      const entry = agentHost.queueEntries(request.sessionId).find((candidate) => candidate.turn.id === result.turn.id);
      return entry
        ? toQueueSummary(entry)
        : {
            id: result.turn.id,
            sessionId: request.sessionId,
            content: request.content,
            ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
            ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
            position: 0,
            createdAt: new Date().toISOString(),
          };
    },
    list(sessionId: string): QueuedTurnSummary[] {
      return agentHost.queueEntries(sessionId).map(toQueueSummary);
    },
    async remove(turnId: string): Promise<void> {
      const turn = agentHost.getTurn(turnId);
      const entry = agentHost.queueEntries(turn.sessionId).find((candidate) => candidate.turn.id === turnId);
      // Guard and serialize before the Rust transaction, but keep the live row
      // until it succeeds. This raw RPC also removes turn_queue atomically;
      // do not call the collaboration service (it re-enters Host admission) or
      // issue a second queueRemove that could fail after cancellation committed.
      await forIpc(() => agentHost.cancelTurn(DESKTOP_PRINCIPAL, turnId,
        entry?.sessionMessageId ? async (record) => {
          const result = await requireHost().call<{ runningTurnIds?: string[] }>("session.collaboration.cancel", {
            sessionId: record.sessionId,
            messageId: record.sessionMessageId,
          });
          if (result.runningTurnIds?.length) throw new Error("Collaboration message is already running and cannot be removed from the queue");
        } : undefined,
      ));
    },
    async cancelSessionMessage(sessionId: string, messageId: string): Promise<boolean> {
      return forIpc(() => agentHost.cancelSessionMessage(DESKTOP_PRINCIPAL, sessionId, messageId));
    },
    async prioritize(turnId: string, immediate = false, expectedTurnId?: string | null) {
      if (immediate) {
        const result = await forIpc(() => agentHost.sendQueuedNow(DESKTOP_PRINCIPAL, turnId, expectedTurnId));
        return { delivery: result.delivery, cleanupPending: result.cleanupPending };
      }
      await forIpc(() => agentHost.prioritizeTurn(DESKTOP_PRINCIPAL, turnId));
      return { delivery: "queued" as const };
    },
    async reorder(
      turnId: string,
      direction: import("@asterdesk/agent-host").QueueReorderDirection,
    ): Promise<{ moved: boolean }> {
      return forIpc(() => agentHost.reorderTurn(DESKTOP_PRINCIPAL, turnId, direction));
    },
  };

  return {
    agentHost,
    mobilePrediction: options.mobilePrediction,
    /** Internal seams used by the optional LAN RACP server. */
    getHost: options.getHost,
    assistantController: options.assistantController,
    invoke: options.invoke,
    channels: options.channels,
    isSessionBusy: options.isSessionBusy,
    queue,
    /**
     * A normal renderer prompt must never authorize persisted queue work.
     * Restored rows are released only by an explicit queue action such as
     * `sendQueuedNow`; otherwise an old prompt could be dispatched after a
     * later, unrelated prompt completes.
     */
    acceptLocalPrompt(_request: AgentPromptRequest, _result: { accepted?: boolean; turnId?: string } | undefined): void {
      // Kept as a compatibility seam for the IPC registrar. Intentionally no-op.
    },
    /** A ledger stores the actual durable turn, which can differ from a queue ID. */
    async interruptSessionMessage(sessionId: string, turnId: string): Promise<boolean> {
      const result = await options.invoke(options.channels.agentAbort, [{ sessionId, turnId }]) as { aborted?: boolean } | undefined;
      return result?.aborted !== false;
    },
    /** Feed one normalized runtime event; `agent_end` after an abort is `turn.interrupted`. */
    ingest(envelope: AgentEventEnvelope): void {
      const interrupted =
        envelope.event.type === "agent_end" && abortingSessions.has(envelope.sessionId);
      if (envelope.event.type === "agent_end" || envelope.event.type === "error") {
        abortingSessions.delete(envelope.sessionId);
      }
      try {
        agentHost.ingest(envelope, { interrupted });
      } catch (error) {
        options.log("warn", "agent host ingest failed", {
          sessionId: envelope.sessionId,
          type: envelope.event.type,
          error: String(error),
        });
      }
    },
    /** Host-core notifications and successful resolve responses share one authority. */
    syncPlanningState(event: PlanningStateEvent): void {
      agentHost.syncPlanningState(event);
    },
    /** The desktop card or an IPC caller settled an approval outside the module. */
    settleApproval(
      approvalId: string,
      outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: string },
    ): void {
      if (resolvingViaModule.has(approvalId)) return;
      const permissionMode = isGlobalPermissionMode(outcome.permissionMode)
        ? (outcome.permissionMode as RacpPermissionMode)
        : undefined;
      try {
        agentHost.settleApprovalExternally(approvalId, {
          ...(outcome.decision ? { decision: outcome.decision } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        });
      } catch (error) {
        options.log("warn", "agent host settle failed", { approvalId, error: String(error) });
      }
    },
    /**
     * The runtime settled one turn. Main is authoritative here: a real abort can
     * lose its terminal event (`isStaleTerminalEvent` drops a terminal event for
     * a turn main no longer owns, and the runtime need not emit one), and a turn
     * left active in the Host would hold the queue forever.
     */
    endTurn(
      sessionId: string,
      turnId: string,
      status: "completed" | "failed" | "interrupted" | "canceled",
      error?: { code: string; message: string; retriable: boolean; traceId: string },
    ): void {
      abortingSessions.delete(sessionId);
      try {
        agentHost.endTurn(sessionId, turnId, status, error ? { error } : {});
      } catch (error_) {
        options.log("warn", "agent host end turn failed", {
          sessionId,
          turnId,
          status,
          error: String(error_),
        });
      }
    },
    markAborting(sessionId: string): void {
      abortingSessions.add(sessionId);
    },
    notifySessionsChanged(reason: string): void {
      options.onSessionsChange?.({ reason });
    },
    async publishSessionChange(
      kind: "session.created" | "session.changed" | "session.archived",
      sessionId: string,
    ): Promise<void> {
      try {
        const summary = await sessions.get(sessionId);
        if (summary) agentHost.publishSessionChange(kind, summary);
      } catch (error) {
        options.log("warn", "agent host session change publish failed", {
          sessionId,
          kind,
          error: String(error),
        });
      }
    },
    publishHostChange(resource: string): void {
      try {
        agentHost.publishHostChange(resource);
      } catch (error) {
        options.log("warn", "agent host resource change publish failed", {
          resource,
          error: String(error),
        });
      }
    },
  };
}

export type AgentHostBridge = ReturnType<typeof createAgentHostBridge>;

/** Surface a module error through the IPC error contract (`errorCode`). */
async function forIpc<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RacpError) {
      throw Object.assign(new Error(error.message), {
        errorCode: error.code,
        details: error.details,
      });
    }
    throw error;
  }
}

function toQueueSummary(entry: QueueEntryView): QueuedTurnSummary {
  return {
    id: entry.turn.id,
    sessionId: entry.turn.sessionId,
    content: entry.content,
    ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(entry.attachments ? { attachments: entry.attachments } : {}),
    position: entry.turn.queuePosition ?? 0,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    queueStatus: entry.queueStatus,
    createdAt: entry.turn.startedAt ?? new Date().toISOString(),
  };
}
