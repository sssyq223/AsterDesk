import type { SessionCollaborationSummary, UiMessage } from "@asterdesk/shared";
import { assistantWorkLink, assistantWorkState, assistantWorkTitle } from "./assistant-work-links";
import type { ComposerPrefill } from "./composer-smart-stop";

export type AssistantWorkOverviewState =
  | "waiting_permission"
  | "running"
  | "queued"
  | "retrying"
  | "returned"
  | "paused"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown";

export type AssistantWorkOverviewItem = {
  messageId: string;
  sessionId: string;
  title: string;
  projectLabel?: string;
  modelLabel?: string;
  state: AssistantWorkOverviewState;
  isActive: boolean;
  sessionExists: boolean;
};

export type AssistantWorkOverviewSummary = {
  items: AssistantWorkOverviewItem[];
  settledMessageIds: string[];
  waitingPermission: number;
  running: number;
  active: number;
  total: number;
};

export type AssistantWorkSessionMeta = {
  id: string;
  title?: string;
  projectPath?: string;
  modelId?: string;
};

const ACTIVE_STATES = new Set<AssistantWorkOverviewState>([
  "waiting_permission",
  "running",
  "queued",
  "retrying",
]);

export function isActiveWorkState(state: AssistantWorkOverviewState): boolean {
  return ACTIVE_STATES.has(state);
}

/** Extract a concise project directory basename, or undefined for non-project sessions. */
export function assistantWorkProjectLabel(projectPath?: string): string | undefined {
  const normalized = projectPath?.trim().replace(/[\\/]+$/, "");
  if (!normalized) return undefined;
  return normalized.split(/[\\/]/).pop()?.trim() || undefined;
}

/**
 * Combine an exact receipt projection with live store signals so permission
 * waits surface immediately without overriding settled durable outcomes.
 */
export function resolveAssistantWorkLiveState(
  receiptState: AssistantWorkOverviewState,
  options: {
    hasReceipt?: boolean;
    isRunning?: boolean;
    hasPendingPermission?: boolean;
  },
): AssistantWorkOverviewState {
  const receiptSettled =
    options.hasReceipt &&
    !ACTIVE_STATES.has(receiptState) &&
    receiptState !== "unknown";
  if (receiptSettled) return receiptState;
  if (options.hasPendingPermission) return "waiting_permission";
  if (!options.hasReceipt && options.isRunning) return "running";
  return receiptState;
}

function sortPriority(state: AssistantWorkOverviewState): number {
  if (state === "waiting_permission") return 0;
  if (state === "running" || state === "retrying" || state === "queued") return 1;
  return 2;
}

export const DISMISSED_OVERVIEW_STORAGE_KEY = "asterdesk.assistantWorkOverview.dismissed.v1";
export const CLEARED_BEFORE_OVERVIEW_STORAGE_KEY = "asterdesk.assistantWorkOverview.clearedBefore.v1";
const OVERVIEW_PREFS_EVENT = "asterdesk:assistant-work-overview-prefs";
const MAX_DISMISSED_IDS = 200;

function notifyOverviewPrefsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OVERVIEW_PREFS_EVENT));
  }
}

export function subscribeAssistantWorkOverviewPrefs(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(OVERVIEW_PREFS_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(OVERVIEW_PREFS_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

export function parseTimestampMs(raw?: string): number {
  const value = raw?.trim();
  if (!value) return Number.NaN;
  // Normalize naive SQLite UTC timestamps ("YYYY-MM-DD HH:MM:SS") so UTC+8 local parsing never shifts them forward.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return Date.parse(`${value.replace(" ", "T")}Z`);
  }
  return Date.parse(value);
}

function resolveDispatchCreatedAtMs(messages: readonly UiMessage[], index: number): number {
  const direct = parseTimestampMs(messages[index]?.createdAt);
  if (Number.isFinite(direct)) return direct;
  for (let delta = 1; delta <= 6; delta++) {
    const prev = index - delta >= 0 ? parseTimestampMs(messages[index - delta]?.createdAt) : Number.NaN;
    if (Number.isFinite(prev)) return prev;
    const next = index + delta < messages.length ? parseTimestampMs(messages[index + delta]?.createdAt) : Number.NaN;
    if (Number.isFinite(next)) return next;
  }
  return Number.NaN;
}

export function readOverviewClearedBefore(assistantSessionId: string): number | undefined {
  if (typeof localStorage === "undefined" || !assistantSessionId) return undefined;
  try {
    const raw = localStorage.getItem(CLEARED_BEFORE_OVERVIEW_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const value = parsed?.[assistantSessionId];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writeOverviewClearedBefore(assistantSessionId: string, timestampMs: number): number {
  const value = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  if (typeof localStorage === "undefined" || !assistantSessionId) return value;
  try {
    const raw = localStorage.getItem(CLEARED_BEFORE_OVERVIEW_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    const next = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed } : {};
    next[assistantSessionId] = Math.max(next[assistantSessionId] ?? 0, value);
    localStorage.setItem(CLEARED_BEFORE_OVERVIEW_STORAGE_KEY, JSON.stringify(next));
    notifyOverviewPrefsChanged();
    return next[assistantSessionId];
  } catch {
    return value;
  }
}

export function readDismissedOverviewIds(assistantSessionId: string): string[] {
  if (typeof localStorage === "undefined" || !assistantSessionId) return [];
  try {
    const raw = localStorage.getItem(DISMISSED_OVERVIEW_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const list = parsed?.[assistantSessionId];
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
  } catch {
    return [];
  }
}

export function writeDismissedOverviewIds(assistantSessionId: string, ids: readonly string[]): string[] {
  const unique = Array.from(new Set(ids.filter(Boolean))).slice(-MAX_DISMISSED_IDS);
  if (typeof localStorage === "undefined" || !assistantSessionId) return unique;
  try {
    const raw = localStorage.getItem(DISMISSED_OVERVIEW_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
    const next = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed } : {};
    if (unique.length > 0) next[assistantSessionId] = unique;
    else delete next[assistantSessionId];
    localStorage.setItem(DISMISSED_OVERVIEW_STORAGE_KEY, JSON.stringify(next));
    notifyOverviewPrefsChanged();
  } catch {
    /* Storage quota or restricted contexts never break overview rendering. */
  }
  return unique;
}

/**
 * Build a bounded, deduplicated overview of SessionTask dispatches owned by an
 * assistant conversation, prioritized by live intervention need.
 */
export function buildAssistantWorkOverview(input: {
  messages?: readonly UiMessage[];
  sessions: readonly AssistantWorkSessionMeta[];
  runningSessions?: Readonly<Record<string, boolean>>;
  pendingPermissions?: Readonly<Record<string, ReadonlyArray<unknown>>>;
  summaries?: Readonly<Record<string, SessionCollaborationSummary | undefined>>;
  dismissedMessageIds?: ReadonlySet<string> | readonly string[];
  clearedBefore?: number;
  maxItems?: number;
  includeDeleted?: boolean;
}): AssistantWorkOverviewSummary {
  const {
    messages,
    sessions,
    runningSessions,
    pendingPermissions,
    summaries,
    dismissedMessageIds,
    clearedBefore,
    maxItems = 12,
    includeDeleted = false,
  } = input;
  if (!messages?.length) {
    return { items: [], settledMessageIds: [], waitingPermission: 0, running: 0, active: 0, total: 0 };
  }

  const dismissed =
    dismissedMessageIds instanceof Set
      ? dismissedMessageIds
      : Array.isArray(dismissedMessageIds) && dismissedMessageIds.length
        ? new Set(dismissedMessageIds)
        : undefined;

  const sessionMap = new Map<string, AssistantWorkSessionMeta>();
  for (const session of sessions) sessionMap.set(session.id, session);

  const seenReceipts = new Set<string>();
  const seenSessions = new Set<string>();
  const collected: AssistantWorkOverviewItem[] = [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const link = assistantWorkLink(messages[i]);
    if (!link || seenReceipts.has(link.messageId)) continue;
    seenReceipts.add(link.messageId);
    // A live worker signal belongs only to its newest dispatch.
    const latest = !seenSessions.has(link.sessionId);
    seenSessions.add(link.sessionId);

    const session = sessionMap.get(link.sessionId);
    if (!session && !includeDeleted) continue;
    const summary = summaries?.[link.messageId];
    const receiptState: AssistantWorkOverviewState = summary
      ? (assistantWorkState(summary, link.messageId) as AssistantWorkOverviewState)
      : "unknown";
    const state = resolveAssistantWorkLiveState(receiptState, {
      hasReceipt: Boolean(summary),
      isRunning: latest && Boolean(runningSessions?.[link.sessionId]),
      hasPendingPermission: latest && Boolean(pendingPermissions?.[link.sessionId]?.length),
    });
    const active = isActiveWorkState(state);
    // Active tasks always surface even if an older receipt was dismissed; only
    // settled records honor user dismissal or clear-all cutoff.
    if (!active && dismissed?.has(link.messageId)) continue;
    if (!active && clearedBefore !== undefined) {
      const createdAtMs = resolveDispatchCreatedAtMs(messages, i);
      // Treat undated historical settled records as older than the clear cutoff
      // so hydrated rows with missing timestamps can never resurrect after clearing.
      if (!Number.isFinite(createdAtMs) || createdAtMs <= clearedBefore) continue;
    }

    collected.push({
      messageId: link.messageId,
      sessionId: link.sessionId,
      title: assistantWorkTitle(link, summary?.title, session?.title),
      projectLabel: assistantWorkProjectLabel(session?.projectPath),
      modelLabel: session?.modelId?.trim() || undefined,
      state,
      isActive: active,
      sessionExists: Boolean(session),
    });
  }

  const ranked = collected
    .map((item, order) => ({ item, order, priority: sortPriority(item.state) }))
    .sort((a, b) => a.priority - b.priority || a.order - b.order)
    .map((entry) => entry.item);

  let waitingPermission = 0;
  let running = 0;
  for (const item of ranked) {
    if (item.state === "waiting_permission") waitingPermission++;
    else if (item.isActive) running++;
  }

  return {
    items: ranked.slice(0, maxItems),
    settledMessageIds: ranked.filter((item) => !item.isActive).map((item) => item.messageId),
    waitingPermission,
    running,
    active: waitingPermission + running,
    total: ranked.length,
  };
}

/** Format a compact elapsed duration for active work cards and watchdog alerts. */
export function formatWorkElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(1, Math.floor(elapsedMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** Build a non-destructive prefill targeting the assistant composer. */
export function createAssistantFollowUpPrefill(
  assistantSessionId: string,
  text: string,
): ComposerPrefill {
  return {
    sessionId: assistantSessionId,
    text,
    fileReferences: [],
    appendIfNonEmpty: true,
  };
}
