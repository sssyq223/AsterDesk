/** Shared public types grouped by the owning application domain. */
import type { Mode } from "./common.js";
import type { SessionThinkingLevel, ThinkingLevel } from "./models.js";
import type { PermissionMode } from "./permissions.js";
import type { UiMessage } from "./messages.js";
import type { PlanningState } from "./plans.js";

/**
 * Which authority owns a session's transcript.
 *
 * - `desktop`: this desktop's own host-core (the default; older hosts omit the
 *   field and it is normalized to `desktop`).
 * - `pi-native`: an imported Pi CLI session, read-mostly.
 * - `remote`: a session that lives on a paired remote `pi-host` and is driven
 *   over RACP-WS. The renderer treats it exactly like a `desktop` session apart
 *   from a display badge; the local/remote split is resolved in Electron main.
 */
export type SessionSource = "desktop" | "pi-native" | "remote";

export type SessionCapabilities = {
  canPrompt: boolean;
  canStop: boolean;
  canRefresh: boolean;
};

/** Durable provenance for a one-shot SideAsk branch. Keeping this on the
 * session row prevents background title generation or a renderer restart from
 * turning the hidden child into a normal sidebar conversation. */
export type SideAskParent = {
  sessionId: string;
  messageId: string;
  question?: string;
  displayQuestion?: string;
  selectedText?: string;
  /** Zero-based match in the rendered message. Older records use the first match. */
  selectedTextOccurrence?: number;
  title?: string;
};

export type SessionSummary = {
  id: string;
  /** Transcript authority. Omitted by older hosts and normalized to `desktop`. */
  source?: SessionSource;
  /** Native sessions expose only safe actions in the first continuation slice. */
  capabilities?: SessionCapabilities;
  /** Stable machine-readable reason why a native session cannot be continued. */
  readOnlyReason?: string;
  sideAskParent?: SideAskParent;
  /** This catalog entry was created by a scheduled task run. */
  scheduledRun?: boolean;
  title: string;
  /** Number of messages in the current canonical transcript. */
  messageCount: number;
  projectPath?: string;
  modelId?: string;
  providerId?: string;
  mode: Mode;
  thinkingLevel: SessionThinkingLevel;
  /** Per-session permission mode; `inherit` follows the global default (D115). */
  permissionMode: PermissionMode;
  /** Absent on older hosts; default service tier unless explicitly enabled. */
  fastMode?: boolean;
  /** Effective capability for this session's exact provider/model pair. */
  supportsReasoning?: boolean;
  /** Effective image-input capability for this session's exact model. */
  supportsVision?: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
  updatedAt: string;
  createdAt: string;
};

export type SessionDetail = SessionSummary & {
  messages: UiMessage[];
  /** Owning Task for a nested search target; context only, outside page cursors. */
  navigationParent?: UiMessage;
  /** Zero-based offset of the first message returned by a bounded history read. */
  messageStart?: number;
  /** Exclusive physical end of a bounded read; not the deduplicated length. */
  messageEnd?: number;
  hasMoreAfter?: boolean;
  /** True when older messages must be requested with another bounded read. */
  hasMoreBefore?: boolean;
  /** The checkpoint that governs the next model request, i.e. the last of
   * `compactions`. Restored by the runtime on load. */
  compaction?: ContextCompactionRecord;
  /** Every durable checkpoint, oldest first: the transcript shows one row per
   * compaction, the way Codex emits one `ContextCompaction` turn item each. */
  compactions?: ContextCompactionRecord[];
  /** Host-owned unfinished display row; never part of model context. */
  compactionProgress?: ContextCompactionProgress;
};

/**
 * @deprecated Not surfaced in settings and not persisted through to the
 * runtime. Retained as the runtime's construction-time override, which the
 * tests use to build a compaction-disabled session.
 */
export type ContextCompactionSettings = {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
};

export type ContextCompactionRecord = {
  id: string;
  summary: string;
  firstKeptMessageId?: string;
  throughMessageId: string;
  tokensBefore: number;
  usage?: unknown;
  retainedTail?: unknown[];
  details?: unknown;
  providerId?: string;
  modelId?: string;
  createdAt: string;
};

/** What the context inspector shows about the installed checkpoint. */
export type ContextCompactionStatus = {
  /** How many checkpoints this session has installed, oldest counted as 1. */
  generation: number;
  /** Estimated tokens the summary itself occupies in the model context. */
  summaryTokens: number;
};

/**
 * One compaction, as the transcript renders it — Codex emits a
 * `ContextCompaction` turn item per compaction and this is its equivalent.
 *
 * Both the durable record and the live `compaction_end` event carry a mark
 * rather than the record itself. The mark includes only the bounded summary
 * text needed for the optional transcript card, never the retained tail.
 */
export type ContextCompactionMark = ContextCompactionStatus & {
  /** Only explicit manual completions carry this flag. */
  manual?: true;
  /** Actual installed coverage when the display anchor belongs to an earlier attempt. */
  contextThroughMessageId?: string;
  id: string;
  /** Missing on legacy/completed rows. Failed attempts keep the same identity. */
  phase?: ContextCompactionProgress["phase"];
  attempt?: number;
  /** ISO timestamp of the current attempt; absent on legacy rows. */
  startedAt?: string;
  /** Memory-only reader content while prepared; never an installed checkpoint. */
  preview?: ContextCompactionProgress["preview"];
  /** The persisted summary, shown on demand from the transcript row. */
  summary?: string;
  /** Stable display anchor; actual coverage may differ after a failed attempt. */
  throughMessageId: string;
  /** First message retained after the checkpoint; used when the covered prefix is not loaded. */
  firstKeptMessageId?: string;
  /** False when the window rolled over without asking for a summary. */
  summarized: boolean;
  /**
   * Present when summary generation failed and the checkpoint carries only a
   * recovery notice plus a retained tail; the row must not present that
   * notice as a summary.
   */
  fallback?: ContextCompactionFallback;
};

/** Versioned display lifecycle, independent of a checkpoint's coverage boundary. */
export type ContextCompactionProgress = {
  version: 1;
  id: string;
  throughMessageId: string;
  phase: "running" | "prepared" | "failed" | "interrupted";
  /** Live status only; omitted from durable progress and invalidated on restart. */
  preview?: { summary: string };
  attempt: number;
  /** ISO timestamp of the current attempt; absent on legacy progress. */
  startedAt?: string;
};

export type ContextCompactionReason = "manual" | "threshold" | "overflow";
export type ContextCompactionFallback = "retained_tail";

export type MessageRevisionSummary = {
  revisionIndex: number;
  isActive: boolean;
  createdAt: string;
  messageCount: number;
};

/** A transient selection for one Desktop-owned durable turn. No credentials. */
export type ModelSwitchStatus = {
  turnId: string;
  version: number;
  providerId: string;
  modelId: string;
  thinkingLevel: SessionThinkingLevel;
  state: "queued" | "applied" | "failed" | "unknown";
  error?: string;
};

export type SessionModelConfiguration = {
  providerId: string;
  modelId: string;
  thinkingLevel?: SessionThinkingLevel;
};

export type AgentStatus = {
  modelSwitch?: ModelSwitchStatus;
  sessionId: string;
  compactionProgress?: ContextCompactionProgress;
  isRunning: boolean;
  /**
   * Subagents still running after their parent turn ended. They are not a
   * parent turn, so they never make `isRunning` true or block the next prompt.
   */
  runningSubagents?: number;
  /**
   * The delegation ids behind `runningSubagents`. A stopped parent turn keeps
   * its delegates running (D352), so a transcript must never turn a leftover
   * `running` node into a terminal one just because its turn ended; only an
   * id the runtime no longer lists has actually stopped being its.
   */
  runningDelegationIds?: string[];
  currentTurnId?: string;
  /** Local monotonic wall-clock anchor for the visible turn timer. */
  turnStartedAt?: number;
  modelId?: string;
  /** Effective model context window used by the active runtime. */
  contextWindow?: number;
  /** Estimated tokens currently held by the active runtime context. */
  contextTokens?: number;
  /** Display provenance, independent of the scheduling/compaction estimate above. */
  contextUsageState?: "actual" | "estimated" | "awaiting";
  /** Last confirmed provider occupancy; while awaiting, this is pre-compaction usage. */
  contextDisplayTokens?: number;
  /** Image blocks in the effective live context; absent when not reconstructed. */
  contextImageCount?: number;
  /**
   * Monotonic durable context generation. Generation 0 is the original
   * window; every installed compaction checkpoint advances it once. The
   * desktop uses this to keep a delayed pre-compaction status frame from
   * replacing the newly installed window's occupancy.
   */
  contextGeneration?: number;
  /** Runtime diagnostics separating durable context from the next request copy. */
  contextDiagnostics?: AgentContextDiagnostics;
  /** Effective model output budget used by the active runtime. */
  maxTokens?: number;
  pendingToolConfirmations: number;
  planningState?: PlanningState;
  pendingPlanId?: string;
  activity?: AgentActivity;
};

export type AgentContextDiagnostics = {
  durableTokens: number;
  requestTokens: number;
  toolResultsShortened: number;
  thinkingBlocksRemoved: number;
};

/** Bounded provider diagnostics shown while the runtime waits before retrying. */
export type AgentActivityError = {
  code: string;
  message: string;
  providerStatus?: number;
  /** Transport errno behind a NETWORK_ERROR, e.g. ENOTFOUND or ECONNRESET. */
  networkCode?: string;
};

/** Coarse child-agent action shown while the parent waits on delegates. */
export type AgentActivityAgentPhase = "waiting-model" | "thinking" | "tool";

export type AgentActivityAgent = {
  name: string;
  lastPhase?: AgentActivityAgentPhase;
  lastToolName?: string;
};

/** The runtime phase that explains a quiet interval in an active turn. */
export type AgentActivity =
  /** Legacy payload only; new turns use waiting-model from prompt preparation. */
  | { phase: "starting"; since: number }
  | {
      phase: "waiting-model";
      since: number;
      /** Present when this request is a provider retry rather than the first attempt. */
      retryAttempt?: number;
    }
  | { phase: "preparing"; since: number }
  | {
      phase: "compacting";
      since: number;
      reason: ContextCompactionReason;
    }
  | { phase: "recovering"; since: number }
  | {
      phase: "retrying";
      since: number;
      attempt: number;
      retryDelayMs?: number;
      error?: AgentActivityError;
    }
  | {
      phase: "waiting-subagents";
      since: number;
      subagentCount: number;
      /** Running targets, in wait order, with the latest coarse child action. */
      agents?: AgentActivityAgent[];
    };

/** Host-owned global search, grouped and paginated by session. */
export type SessionMessageMatch = {
  messageId: string;
  role: "user" | "assistant";
  createdAt: string;
  snippet: string;
};

export type SessionSearchHit = {
  session: SessionSummary;
  projectName?: string | null;
  metadataMatch: boolean;
  messageCount: number;
  matches: SessionMessageMatch[];
};

export type SessionSearchPage = {
  hits: SessionSearchHit[];
  nextOffset: number | null;
};

export type SessionSearchContext = {
  /** Read-only canonical text projection; no mutation or model-facing fields. */
  messages: Pick<UiMessage, "id" | "role" | "content" | "createdAt" | "toolName">[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  previousMatchId: string | null;
  nextMatchId: string | null;
};

export type SessionSearchContextRequest = {
  sessionId: string;
  messageId: string;
  query: string;
  direction?: "around" | "before" | "after";
};
