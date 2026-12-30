/** Shared public types grouped by the owning application domain. */
import type { AppError } from "../errors.js";
import type { PlanExecution, PlanningStateEvent } from "./plans.js";
import type { ContextCompactionFallback, ContextCompactionMark, ContextCompactionReason } from "./sessions.js";
import type { AgentStatus } from "./sessions.js";
import type { MessageUsage, ToolTokenUsage, UiMessage } from "./messages.js";
import type { PermissionDecision, Risk } from "./permissions.js";
import type { ThinkingLevel } from "./models.js";
import type { RacpPermissionMode } from "../racp.js";

export type AgentPromptRequest = {
  sessionId: string;
  content: string;
  /** Host-owned collaboration delivery; its durable record supplies the input. */
  sessionMessageId?: string;
  /** Attachments are resolved by Electron main and never trusted by the sidecar. */
  attachments?: AgentPromptAttachment[];
  /**
   * When set, truncate the durable transcript to this many leading messages
   * before appending the new user turn. Used by regenerate / edit-resend so
   * the branch replaces the tail instead of stacking a duplicate turn.
   *
   * Prefer `truncateFromMessageId`: a count is only correct when the renderer
   * holds the entire history, and it is kept for older callers.
   */
  truncateBefore?: number;
  /**
   * Identity of the first message to drop. The host resolves it against its own
   * transcript, so a bounded window or a deduplicated renderer array cannot
   * shift the cut. Takes precedence over `truncateBefore`.
   */
  truncateFromMessageId?: string;
  /**
   * Renderer-chosen id for the new user message (D288). The renderer inserts
   * the row under this id before the host round trip, and the host persists
   * and echoes the durable row under the same id so the echo replaces the
   * optimistic row in place instead of adding a second one. Must be a UUID
   * that is not already in the session; anything else is ignored and the host
   * mints its own.
   */
  messageId?: string;
  /**
   * Renderer snapshot of the chat session visible when the prompt was sent.
   * Electron installs it before asynchronous turn setup for notification
   * suppression; missing, null, or mismatched values fail safe.
   */
  viewingSessionId?: string | null;
  /**
   * Per-turn permission ceiling override (spec §7.3): the effective mode the
   * remote layer computed for this specific turn, which the runtime must apply
   * for tool decisions instead of the session's stored mode. Absent means the
   * session's stored mode is used. Accepted only when the requested mode is
   * narrower than or equal to the session's mode; a wider request is refused
   * before the turn starts. The bridge forwards this end-to-end so the
   * host-core scoping (still pending, R1 leftover) can enforce it turn-locally
   * once it lands.
   */
  permissionMode?: RacpPermissionMode;
};

export type AgentPromptAttachment = {
  path: string;
  name: string;
  kind: "image" | "file";
  mimeType?: string;
  size?: number;
};

export type AgentSteerRequest = Pick<
  AgentPromptRequest,
  "sessionId" | "content" | "attachments" | "messageId" | "sessionMessageId"
> & {
  expectedTurnId: string;
  /**
   * Explicit yield: release this turn's foreground tool waits so the agent can
   * answer now. Omitted or false keeps ordinary steering semantics, where the
   * input is consumed after the current tool batch returns.
   */
  yield?: boolean;
};

export type AgentPromptResponse = {
  accepted: boolean;
  turnId: string;
};

/** One-shot Composer draft enhancement; this never reads session history. */
export type PromptEnhancementRequest = {
  sessionId?: string | null;
  draft: string;
  /** Renderer snapshot of the model currently shown in the Composer. */
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
};

export type PromptEnhancementResponse = {
  enhancedDraft: string;
};

export type SessionSummarizeTitleRequest = {
  sessionId: string;
  userPrompt: string;
  assistantReply?: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
};

export type SessionSummarizeTitleResponse = {
  title: string;
};

export type AgentExecuteApprovedPlanRequest = {
  sessionId: string;
  turnId: string;
  execution: PlanExecution;
};

export type AgentExecuteApprovedPlanResponse = {
  accepted: boolean;
  turnId: string;
};

export type AgentAbortRequest = {
  sessionId: string;
  turnId?: string;
};

/** Request a stop at the next completed agent turn boundary. */
export type AgentStopRequest = {
  sessionId: string;
  turnId?: string;
};

export type AgentStopResponse = {
  requested: boolean;
};

/** One entry of the Host-owned turn queue as the renderer mirrors it (D386). */
export type QueuedTurnSummary = {
  id: string;
  sessionId: string;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  attachments?: AgentPromptAttachment[];
  position: number;
  /** Set only for promoted entries; entries arrive in delivery order. */
  priority?: number;
  /** Host receipt state, independent of durable priority; absent on older bridges. */
  queueStatus?: "queued" | "promoted" | "sending" | "ambiguous" | "delivered";
  createdAt: string;
};

export type AgentQueuePushRequest = {
  sessionId: string;
  content: string;
  sessionMessageId?: string;
  /** Client-chosen stable transcript id for optimistic immediate input. */
  userMessageId?: string;
  attachments?: AgentPromptAttachment[];
  idempotencyKey?: string;
};

export type AgentQueueChangedEvent = {
  sessionId: string;
  entries: QueuedTurnSummary[];
  /** Exact dequeue lifecycle; absence never implies that a removed row was sent. */
  dispatch?: {
    status: "starting" | "accepted" | "failed";
    entry: QueuedTurnSummary;
    error?: string;
  };
};

export type AgentCompactRequest = {
  sessionId: string;
};

export type AgentCompactResponse = {
  accepted: boolean;
};

export type ToolPermissionRequest = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  argsPreview: unknown;
  risk: Risk;
  reason: string;
  /** Absolute host deadline; older permission notifications omit it. */
  expiresAt?: string;
  /** Subagent that asked, when the call came from a delegate (ADR 0062). */
  agentName?: string;
  /** `Task` call that spawned the asking delegate. */
  parentToolCallId?: string;
};

export type ToolPermissionResolution = {
  requestId: string;
  decision: PermissionDecision;
};

/** A model-created question shown in the inline asktool card. */
export type AskToolQuestion = {
  /** Optional display-only metadata keyed by exact option label; never execution authority. */
  optionDetails?: import("../choice-options.js").ChoiceOptionDetail[];
  question: string;
  options: string[];
  multiSelect?: boolean;
};

export type AskToolRequest = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  questions: AskToolQuestion[];
};

/** `null` means the user skipped that question or declined the whole prompt. */
export type AskToolResolution = {
  requestId: string;
  sessionId: string;
  answers: Array<string[] | null>;
};

/** Stable model-facing serialization for one asktool result. */
export function formatAskToolOutput(
  questions: AskToolQuestion[],
  answers: Array<string[] | null>,
): string {
  return questions
    .map((question, index) => {
      const answer = answers[index]?.join("、") ?? "";
      return `${question.question}：${answer}`;
    })
    .join("\n---\n");
}

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messageIds: string[] }
  | { type: "turn_start" }
  | { type: "turn_end"; subagentUsage?: MessageUsage }
  | { type: "message_start"; message: UiMessage }
  | {
      type: "message_update";
      message: UiMessage;
      deltaText?: string;
      deltaThinking?: string;
      /**
       * Append-only streaming frame. Growing `content` / `thinking` are omitted
       * from `message`; apply `deltaText` / `deltaThinking` onto the live row.
       * Snapshot replacements omit this field and still carry a full `message`.
       */
      stream?: "delta";
      resetText?: boolean;
      resetThinking?: boolean;
    }
  | { type: "message_end"; message: UiMessage; precedingAssistant?: UiMessage; replacesMessageId?: string }
  | { type: "user_message_persisted"; optimisticMessageId: string; message: UiMessage }
  /** Ephemeral output progress keyed by assistant message and tool call, never a recorded diff. */
  | {
      type: "write_progress";
      messageId: string;
      toolCallId: string;
      toolName: "Write" | "Edit" | "PatchEdit";
      path?: string;
      lines: number;
    }
  | { type: "tool_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_update"; toolCallId: string; partialResult?: unknown }
  | {
      type: "tool_end";
      toolCallId: string;
      result: unknown;
      isError?: boolean;
      toolUsage?: ToolTokenUsage;
    }
  | ({ type: "planning_state" } & Omit<PlanningStateEvent, "sessionId">)
  | { type: "tool_permission_request"; request: ToolPermissionRequest }
  | { type: "asktool_request"; request: AskToolRequest }
  | {
      type: "compaction_start";
      progress?: import("./sessions.js").ContextCompactionProgress;
      reason: ContextCompactionReason;
      /** True when preparation runs in parallel with the active turn. */
      background?: boolean;
      /** Metadata-only snapshot of checkpoint reconstruction; no transcript content. */
      diagnostics?: {
        historyEntries: number;
        contextMessages: number;
        checkpointId?: string;
        checkpointAttached: boolean;
        boundaryFound: boolean;
        contextUnits: number;
        hardLimitUnits: number;
        headroomUnits: number;
        keepRecentUnits: number;
      };
    }
  | {
      type: "compaction_end";
      progress?: import("./sessions.js").ContextCompactionProgress;
      reason: ContextCompactionReason;
      ok: boolean;
      tokensBefore?: number;
      firstKeptMessageId?: string;
      willRetry: boolean;
      fallback?: ContextCompactionFallback;
      /** Present when a checkpoint was installed: it feeds the transcript row
       * and the context inspector. */
      mark?: ContextCompactionMark;
      error?: { code: string; message: string };
    }
  | { type: "error"; error: AppError }
  | { type: "status"; status: AgentStatus };

export type AgentEventEnvelope = {
  sessionId: string;
  turnId?: string;
  ts: number;
  event: AgentEvent;
  /**
   * Set on every event emitted from inside a subagent (ADR 0062): the `Task`
   * tool call that owns the delegate. Main tags persisted rows with it and
   * skips the turn-lifecycle handling that belongs to the parent alone.
   */
  parentToolCallId?: string;
  /** Definition name of the emitting subagent. */
  agentName?: string;
};
