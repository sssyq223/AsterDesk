import { boundTranscriptToConversationPage, currentDisplayedTranscript, isPreservedPageAdvance, preserveHydratedPageBodies, preserveTranscriptPageBridge, transcriptWasRewritten } from "../../lib/transcript-reading";
import { mergePagedSessionMessages } from "../../lib/session-transcript";
import type {
  AgentEventEnvelope,
  SessionSummary,
  UiMessage,
} from "@asterdesk/shared";
import { applyMessageUpdate } from "@asterdesk/shared";
import { api, type SessionHistoryReadOptions } from "../../lib/api";
import { createNavigationIntentController } from "../../lib/navigation-intent";
import {
  dedupeSessionMessages,
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
  projectMessageEnd,
  removeLiveSessionMessage,
  reconcileUserMessageEvent,
  upsertLiveSessionMessage,
} from "../../lib/session-transcript";
import { sessionIsArchived, type SessionMeta } from "../../lib/sidebar-preferences";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import { formatToolValue } from "../../lib/tool-display";
import { recordPaneTranscript } from "../../lib/session-panes";
import { mergeReminderDelivery, type ReminderDelivery } from "../../lib/assistant-reminder-delivery";
import type { AppState, SessionHistoryWindow } from "../app-state";
import type { StoreAccess } from "../slices/types";

export const SESSION_TRANSCRIPT_CACHE_LIMIT = 20;
export const SESSION_TRANSCRIPT_PAGE_SIZE = 100;
export const SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;

export type SubmittedComposerDraft = {
  messageCountBeforeSend: number;
  draft: ComposerDraftSnapshot;
  abortResolution?: Promise<boolean>;
  resolveAbort?: (restored: boolean) => void;
};

export type SessionConfiguration = Pick<
  SessionSummary,
  "mode"
> &
  Partial<Pick<SessionSummary, "providerId" | "modelId" | "thinkingLevel" | "permissionMode" | "fastMode">>;

export type SessionSelection = { id: string; intent: number };

// Renderer-only ownership result, not an IPC response field.
type SessionDetailRead = Awaited<ReturnType<typeof api.getSession>> & { superseded?: boolean };

type PendingNewSession = { request: Promise<void>; intent: number; bindingKey?: string };

export type SessionRuntime = {
  readonly pendingNewSessionRequests: Map<string, PendingNewSession>;
  readonly sessionTranscriptCache: Map<string, UiMessage[]>;
  readonly liveSessionTranscripts: Set<string>;
  readonly sessionHistoryCache: Map<string, SessionHistoryWindow>;
  readonly submittedComposerDrafts: Map<string, SubmittedComposerDraft>;
  readonly pendingSessionConfigurations: Map<string, SessionConfiguration>;
  readonly sessionConfigurationFlushes: Map<string, Promise<void>>;
  beginNavigationIntent: () => number;
  navigationIntentIsCurrent: (intent: number) => boolean;
  newSessionScopeKey: (projectPath?: string | null) => string;
  latestSessionInScope: (
    sessions: SessionSummary[],
    projectPath: string | null,
    sessionMeta: Record<string, SessionMeta>,
  ) => SessionSummary | undefined;
  liveMessageCountForSession: (
    id: string,
    state: Pick<AppState, "activeSessionId" | "messages" | "retainedTranscripts">,
  ) => number;
  cacheSessionTranscript: (
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ) => void;
  syncTranscriptProjection: (state: AppState, previous: AppState) => void;
  receiveTranscriptDelivery: (delivery: ReminderDelivery) => void;
  /** Revoke reads and snapshots predating an authoritative transcript change. */
  invalidateSessionTranscript: (id: string) => () => boolean;
  forgetDeletedSession: (id: string) => void;
  /** Permanently retire an assistant identity for this renderer lifetime. */
  forgetRetiredAssistant: (id: string) => void;
  loadSessionDetail: (
    id: string,
    options?: SessionHistoryReadOptions,
  ) => Promise<SessionDetailRead>;
  loadFullSessionMessages: (id: string, cache?: boolean) => Promise<UiMessage[] | null>;
  insertOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  retractOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  cacheBackgroundTranscriptEvent: (envelope: AgentEventEnvelope) => void;
  mergeSessionConfiguration: (
    current: SessionConfiguration | undefined,
    next: SessionConfiguration,
  ) => SessionConfiguration;
  queueWorkspaceAlignment: <T>(task: () => Promise<T>) => Promise<T>;
  beginSessionSelection: (id: string, intent: number) => SessionSelection;
  isCurrentSessionSelection: (selection: SessionSelection) => boolean;
  isSessionSelectionPending: (sessionId?: string) => boolean;
  clearSessionSelection: (selection: SessionSelection) => void;
  isSessionSelectionForIntent: (intent: number) => boolean;
  recordToolStart: (
    toolCallId: string,
    value: {
      toolName: string;
      args: unknown;
      createdAt: string;
      parentToolCallId?: string;
      agentName?: string;
    },
  ) => void;
  getToolStart: (toolCallId: string) => {
    toolName: string;
    args: unknown;
    createdAt: string;
    parentToolCallId?: string;
    agentName?: string;
  } | undefined;
  removeToolStart: (toolCallId: string) => void;
  optimisticUserMessageIds: (sessionId: string) => ReadonlySet<string>;
  forgetOptimisticUserMessage: (sessionId: string, messageId: string) => void;
  nextPlanSyncGeneration: (sessionId: string) => number;
  planSyncGeneration: (sessionId: string) => number;
};

type ToolStart = NonNullable<ReturnType<SessionRuntime["getToolStart"]>>;

export function createSessionRuntime({ get, set }: StoreAccess): SessionRuntime {
  const navigationIntents = createNavigationIntentController();
  let pendingSessionSelection: SessionSelection | null = null;
  let sessionWorkspaceQueue: Promise<unknown> = Promise.resolve();

  const pendingNewSessionRequests = new Map<string, PendingNewSession>();
  const sessionTranscriptCache = new Map<string, UiMessage[]>();
  const liveSessionTranscripts = new Set<string>();
  const sessionHistoryCache = new Map<string, SessionHistoryWindow>();
  const submittedComposerDrafts = new Map<string, SubmittedComposerDraft>();
  const pendingSessionConfigurations = new Map<string, SessionConfiguration>();
  const sessionConfigurationFlushes = new Map<string, Promise<void>>();
  const sessionDetailLoads = new Map<string, Promise<SessionDetailRead>>();
  const displayedDetailRequests = new Map<string, string>();
  const retiredAssistantIds = new Set<string>();
  const sessionReadGenerations = new Map<string, { delivery: boolean }>();
  // Subscription recreation must not replay recently deleted durable rows.
  const deliveredMessageIds = new Set<string>();
  const toolStartsByCallId = new Map<string, ToolStart>();
  const optimisticUserMessageIdsBySession = new Map<string, Set<string>>();
  const emptyOptimisticMessageIds = new Set<string>();
  const planSyncGenerations = new Map<string, number>();
  // Workspace alignment can remain queued after transcript loading settles.
  // Retain the navigation kind independently of the pending/loading indicator.
  let lastSessionSelection: SessionSelection | null = null;

  // A switch can try to save the visible frame while its replacement is pending.
  const obsoleteFrames = new WeakMap<UiMessage[], string>();
  function revokeSessionReads(id: string, delivery = false): () => boolean {
    const generation = { delivery };
    sessionReadGenerations.set(id, generation);
    displayedDetailRequests.delete(id);
    for (const key of sessionDetailLoads.keys()) {
      if (JSON.parse(key)[0] === id) sessionDetailLoads.delete(key);
    }
    return () => sessionReadGenerations.get(id) === generation;
  }

  function invalidateSessionTranscript(id: string): () => boolean {
    const isCurrent = revokeSessionReads(id);
    const state = get();
    if (state.activeSessionId === id) obsoleteFrames.set(state.messages, id);
    sessionTranscriptCache.delete(id);
    sessionHistoryCache.delete(id);
    liveSessionTranscripts.delete(id);
    return isCurrent;
  }

  function forgetRetiredAssistant(id: string): void {
    retiredAssistantIds.add(id);
    invalidateSessionTranscript(id);
  }

  function cacheSessionTranscript(
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ): void {
    if (retiredAssistantIds.has(id) || obsoleteFrames.get(messages) === id) return;
    const normalized = dedupeSessionMessages(messages);
    const previousWindow = sessionHistoryCache.get(id);
    const previousMessages = sessionTranscriptCache.get(id);
    // Only an advancing physical page can retire the displayed bridge. Deletes,
    // ordinary stream updates and unwindowed cache writes cannot revive rows.
    if (window?.hasMoreBefore && previousWindow && previousMessages &&
        window.messageStart > previousWindow.messageStart) {
      set(state => {
        const view = state.transcriptViews[id];
        // The first advance has no reading view yet. Only seed it from an
        // active/retained pane, never from an unseen prefetch or an evicted cache.
        // Publish before replacing the cache: reselect can paint that cache as
        // soon as activeSessionId changes, before the detail request commits.
        const displayed = state.activeSessionId === id
          ? state.messages
          : state.retainedSessionIds?.includes(id) ? state.retainedTranscripts[id] : undefined;
        const preserved = preserveTranscriptPageBridge(
          view, view ? previousMessages : currentDisplayedTranscript(displayed ?? [], previousMessages),
          normalized, window.messageStart,
          view ? previousWindow : state.sessionHistory[id],
        );
        return preserved && preserved !== view
          ? { transcriptViews: { ...state.transcriptViews, [id]: preserved } }
          : {};
      });
    }
    // Background detail reads bypass the active-pane rewrite observer. Retire
    // their reading snapshot before a later switch can merge deleted/revised rows.
    const state = get();
    const view = state.transcriptViews[id];
    if (window && previousMessages && view && state.activeSessionId !== id &&
        !state.runningSessions[id] && !state.agentStatuses[id]?.isRunning &&
        transcriptWasRewritten(previousMessages, normalized) &&
        !isPreservedPageAdvance(view, previousMessages, normalized)) {
      const { [id]: _released, ...transcriptViews } = state.transcriptViews;
      set({ transcriptViews, ...(state.subagentPanel?.sessionId === id && state.subagentPanel.searchRequestId
        ? { subagentPanel: null } : {}) });
    }
    sessionTranscriptCache.delete(id);
    sessionTranscriptCache.set(id, normalized);
    // The SideAsk is a second observer of this same canonical background stream.
    // Do not promote it into the main pane's navigation/retention order.
    if (get().sideAskPanelTarget?.childId === id) {
      set(current => ({ retainedTranscripts: { ...current.retainedTranscripts, [id]: normalized } }));
    }
    if (window) sessionHistoryCache.set(id, window);
    while (sessionTranscriptCache.size > SESSION_TRANSCRIPT_CACHE_LIMIT) {
      const oldestId = sessionTranscriptCache.keys().next().value;
      if (typeof oldestId !== "string") break;
      sessionTranscriptCache.delete(oldestId);
      sessionHistoryCache.delete(oldestId);
      liveSessionTranscripts.delete(oldestId);
    }
  }

  function loadSessionDetail(
    id: string,
    options?: SessionHistoryReadOptions,
  ): Promise<SessionDetailRead> {
    if (retiredAssistantIds.has(id)) return Promise.resolve({ session: null });
    const generation = sessionReadGenerations.get(id);
    const requestKey = JSON.stringify([id, options?.messageBefore ?? null,
      options?.messageAround ?? null, options?.messageLimit ?? null,
      options?.conversationLimit ?? null, options?.contentLimit ?? null,
      options?.toolContentLimit ?? null, options?.historyByteBudget ?? null,
      options?.historyRecordBudget ?? null, options?.foldedToolDetails === true]);
    const active = sessionDetailLoads.get(requestKey);
    if (options?.messageBefore === undefined) displayedDetailRequests.set(id, requestKey);
    if (active) return active;
    const atStart = get();
    const source = atStart.activeSessionId === id ? atStart.messages
      : sessionTranscriptCache.get(id) ?? atStart.retainedTranscripts?.[id] ?? [];
    const request = api.getSession(id, options).then((detail) => {
      // A forgotten prefetch must not publish its result or revive a retired cache.
      if (retiredAssistantIds.has(id)) return { session: null };
      const currentGeneration = sessionReadGenerations.get(id);
      if (currentGeneration !== generation || sessionDetailLoads.get(requestKey) !== request) {
        // Delivery supersedes the old page, not the user's entry. Hand the
        // still-owned selection to a fresh read so cold history stays reachable.
        if (currentGeneration !== generation && currentGeneration?.delivery &&
            pendingSessionSelection?.id === id && navigationIntents.isCurrent(pendingSessionSelection.intent) &&
            options?.conversationLimit && options.messageBefore === undefined && options.messageAround === undefined &&
            get().sessionDeletionStates?.[id] !== "deleted") return loadSessionDetail(id, options);
        return { session: null, superseded: true };
      }
      if (detail.session && options?.messageBefore === undefined && displayedDetailRequests.get(id) === requestKey) {
        const state = get();
        const current = state.activeSessionId === id ? state.messages
          : sessionTranscriptCache.get(id) ?? state.retainedTranscripts[id] ?? [];
        // An evicted pane can still have cached rows. Its initial reveal may
        // drop older conversations, but cannot add or replace any row.
        const baseline = options?.conversationLimit && current.length < source.length &&
            atStart.activeSessionId !== id && !atStart.retainedSessionIds?.includes(id)
          ? boundTranscriptToConversationPage(source)
          : source;
        const changed = baseline.length !== current.length || baseline.some((row, index) => row !== current[index]);
        // A warm reader can edit/delete/submit while this read is in flight.
        // Never let that older response undo a newer canonical publication.
        // Live append-only changes still merge below; idle durable authority is
        // unchanged when the local projection has not moved since dispatch.
        if (options?.conversationLimit && changed &&
            ((!state.runningSessions[id] && !state.agentStatuses[id]?.isRunning) ||
              transcriptWasRewritten(baseline, current))) return { session: null, superseded: true };
        let session = detail.session;
        // Normalize before both the eager cache write and the returned selection
        // detail. Normalizing only the cache lets selectSession overwrite it again.
        if (options?.contentLimit !== undefined && (options.conversationLimit || options.messageLimit)) {
          const displayed = state.activeSessionId === id;
          const cached = sessionTranscriptCache.get(id);
          const previous = displayed ? state.messages : cached ?? state.retainedTranscripts[id] ?? [];
          const previousWindow = displayed || !cached ? state.sessionHistory[id] : sessionHistoryCache.get(id);
          session = { ...session, messages: preserveHydratedPageBodies(
            session.messages ?? [], previous, session.messageStart, previousWindow,
          ) };
        }
        const liveMessages =
          sessionTranscriptCache.get(id) ?? state.retainedTranscripts[id];
        // The durable session is authoritative once the turn is idle.  The
        // live set is only provenance for a stream that is still running;
        // keeping an old idle cache here can resurrect rows from an earlier
        // branch/session switch when the detail request is re-read later.
        const liveTurn =
          state.runningSessions[id] === true ||
          state.agentStatuses[id]?.isRunning === true;
        const messages =
          liveTurn &&
          liveMessages
            ? (options?.conversationLimit ? mergePagedSessionMessages : mergeLiveSessionMessages)(session.messages ?? [], liveMessages)
            : session.messages ?? [];
        cacheSessionTranscript(id, messages, {
          messageStart: session.messageStart ?? 0,
          hasMoreBefore: session.hasMoreBefore === true,
          contentLimited: options?.contentLimit !== undefined,
        });
        detail = { ...detail, session };
      }
      return detail;
    });
    sessionDetailLoads.set(requestKey, request);
    const clear = () => {
      if (
        sessionDetailLoads.get(requestKey) === request
      ) {
        sessionDetailLoads.delete(requestKey);
      }
    };
    void request.then(clear, clear);
    return request;
  }

  /** Every canonical writer (streaming, edits, retries) shares this cache boundary. */
  function syncTranscriptProjection(state: AppState, previous: AppState) {
    if (state.messages === previous.messages && state.activeSessionId === previous.activeSessionId) return;
    const id = state.activeSessionId;
    if (!id || retiredAssistantIds.has(id)) return;
    if (state.runningSessions[id] || previous.runningSessions[id]) liveSessionTranscripts.add(id);
    cacheSessionTranscript(id, state.messages, state.sessionHistory[id]);
    if (state.retainedTranscripts[id] === state.messages) return;
    set((current) => current.activeSessionId === id
      ? recordPaneTranscript(current, id, current.messages) : {});
  }

  async function loadFullSessionMessages(id: string, cache = true): Promise<UiMessage[] | null> {
    if (retiredAssistantIds.has(id)) return null;
    const generation = sessionReadGenerations.get(id);
    const detail = await api.getSession(id);
    if (retiredAssistantIds.has(id) || sessionReadGenerations.get(id) !== generation || !detail.session) return null;
    const messages = detail.session.messages ?? [];
    if (cache) cacheSessionTranscript(id, messages, {
        messageStart: 0,
        hasMoreBefore: false,
      });
    return messages;
  }

  /** Persisted deliveries share the canonical cache without starting a live turn. */
  function receiveTranscriptDelivery(delivery: ReminderDelivery): void {
    const { sessionId, message } = delivery;
    const state = get();
    if (retiredAssistantIds.has(sessionId) || state.sessionDeletionStates?.[sessionId] === "deleted") return;
    const key = JSON.stringify([sessionId, message.id]);
    if (deliveredMessageIds.has(key)) return;
    deliveredMessageIds.add(key);
    if (deliveredMessageIds.size > 256) deliveredMessageIds.delete(deliveredMessageIds.values().next().value!);
    const current = state.activeSessionId === sessionId ? state.messages
      : sessionTranscriptCache.get(sessionId) ?? state.retainedTranscripts[sessionId] ?? [];
    if (!current.some(row => row.id === message.id)) {
      // Detach pre-delivery reads, but keep pages/bodies and let later durable
      // reads replace this projection normally (including edits and deletions).
      revokeSessionReads(sessionId, true);
      cacheSessionTranscript(sessionId, [...current, message],
        sessionHistoryCache.get(sessionId) ?? state.sessionHistory[sessionId]);
    }
    // Only existing panes are mirrored; unseen sessions use the bounded cache.
    set(current => mergeReminderDelivery(current, delivery));
  }

  function insertOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    let ids = optimisticUserMessageIdsBySession.get(sessionId);
    if (!ids) {
      ids = new Set<string>();
      optimisticUserMessageIdsBySession.set(sessionId, ids);
    }
    ids.add(message.id);
    const state = get();
    if (state.activeSessionId === sessionId) {
      set((current) => ({
        messages: upsertLiveSessionMessage(current.messages, message),
      }));
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached) {
      cacheSessionTranscript(
        sessionId,
        upsertLiveSessionMessage(cached, message),
      );
    }
  }

  function retractOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    forgetOptimisticUserMessage(sessionId, message.id);
    const state = get();
    if (state.activeSessionId === sessionId) {
      set((current) =>
        current.messages.includes(message)
          ? { messages: removeLiveSessionMessage(current.messages, message.id) }
          : current,
      );
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached?.includes(message)) {
      cacheSessionTranscript(
        sessionId,
        removeLiveSessionMessage(cached, message.id),
      );
    }
  }

  function forgetOptimisticUserMessage(sessionId: string, messageId: string): void {
    const ids = optimisticUserMessageIdsBySession.get(sessionId);
    if (!ids) return;
    ids?.delete(messageId);
    if (!ids.has(messageId)) {
      const state = get();
      const rows = state.activeSessionId === sessionId
        ? state.messages
        : sessionTranscriptCache.get(sessionId) ?? state.retainedTranscripts[sessionId] ?? [];
      for (const id of [...ids]) {
        if (!rows.some((row) => row.id === id)) ids.delete(id);
      }
    }
    if (ids?.size === 0) optimisticUserMessageIdsBySession.delete(sessionId);
  }

  function projectTranscriptEvent(current: UiMessage[], envelope: AgentEventEnvelope): UiMessage[] {
    const { event } = envelope;
    let next = current;
    switch (event.type) {
      case "message_start":
        next = event.message.role === "user"
          ? reconcileUserMessageEvent(
              current,
              event.message,
              optimisticUserMessageIdsBySession.get(envelope.sessionId),
            )
          : upsertLiveSessionMessage(current, event.message);
        break;
      case "message_update": {
        const previous = current.find((message) => message.id === event.message.id);
        next = upsertLiveSessionMessage(current, applyMessageUpdate(previous, event));
        break;
      }
        break;
      case "message_end": {
        next = event.message.role === "user"
          ? reconcileUserMessageEvent(
              current,
              event.message,
              optimisticUserMessageIdsBySession.get(envelope.sessionId),
            )
          : projectMessageEnd(current, event);
        break;
      }
      case "tool_start":
        next = upsertLiveSessionMessage(current, {
          id: event.toolCallId,
          role: "tool",
          content: "",
          createdAt: new Date(envelope.ts).toISOString(),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolArgs: event.args,
          toolStatus: "running",
          status: "streaming",
          ...(envelope.parentToolCallId
            ? { parentToolCallId: envelope.parentToolCallId }
            : {}),
          ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        });
        break;
      case "tool_update": {
        if (event.partialResult === undefined) return current;
        const existing = current.find(
          (message) =>
            message.toolCallId === event.toolCallId &&
            message.toolStatus === "running",
        );
        if (!existing) return current;
        next = upsertLiveSessionMessage(current, {
          ...existing,
          content:
            typeof event.partialResult === "string"
              ? event.partialResult
              : formatToolValue(event.partialResult),
          toolResult: event.partialResult,
        });
        break;
      }
      case "tool_end": {
        const toolStart = toolStartsByCallId.get(event.toolCallId);
        const completedAt = new Date(envelope.ts).toISOString();
        const completed: UiMessage = {
          id: event.toolCallId,
          role: "tool",
          content:
            typeof event.result === "string"
              ? event.result
              : JSON.stringify(event.result, null, 2),
          createdAt: toolStart?.createdAt ?? completedAt,
          toolCallId: event.toolCallId,
          ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
          ...(toolStart ? { toolArgs: toolStart.args } : {}),
          toolCompletedAt: completedAt,
          toolDurationMs: toolStart
            ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
            : 0,
          toolStatus: event.isError ? "error" : "success",
          toolResult: event.result,
          ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
          status: "complete",
          isError: event.isError,
        };
        const existing = current.find(
          (message) => message.toolCallId === event.toolCallId,
        );
        next = existing
          ? upsertLiveSessionMessage(current, {
              ...existing,
              ...completed,
              toolName: existing.toolName ?? completed.toolName,
              toolArgs: existing.toolArgs ?? completed.toolArgs,
              createdAt: existing.createdAt || completed.createdAt,
            })
          : upsertLiveSessionMessage(current, completed);
        break;
      }
      default:
        return current;
    }

    return next;
  }

  function cacheBackgroundTranscriptEvent(envelope: AgentEventEnvelope): void {
    const { sessionId } = envelope;
    if (retiredAssistantIds.has(sessionId)) return;
    const state = get();
    const current =
      sessionTranscriptCache.get(sessionId) ?? state.retainedTranscripts[sessionId];
    if (!current) return;

    const next = projectTranscriptEvent(current, envelope);
    if (next === current) return;
    liveSessionTranscripts.add(sessionId);
    cacheSessionTranscript(
      sessionId,
      next,
      sessionHistoryCache.get(sessionId) ?? state.sessionHistory[sessionId],
    );
  }

  function queueWorkspaceAlignment<T>(task: () => Promise<T>): Promise<T> {
    const next = sessionWorkspaceQueue.then(task, task);
    sessionWorkspaceQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function recordToolStart(toolCallId: string, value: ToolStart): void {
    if (toolStartsByCallId.size >= 512) {
      const oldest = toolStartsByCallId.keys().next().value;
      if (oldest !== undefined) toolStartsByCallId.delete(oldest);
    }
    toolStartsByCallId.set(toolCallId, value);
  }

  return {
    pendingNewSessionRequests,
    sessionTranscriptCache,
    liveSessionTranscripts,
    sessionHistoryCache,
    syncTranscriptProjection,
    receiveTranscriptDelivery,
    invalidateSessionTranscript,
    forgetDeletedSession: (id) => {
      // Workspace alignment may still be awaiting the host after selection settles.
      // Only revoke the deleted session's intent, never a newer navigation.
      if (lastSessionSelection?.id === id && navigationIntents.isCurrent(lastSessionSelection.intent)) {
        navigationIntents.begin();
      }
      invalidateSessionTranscript(id);
      planSyncGenerations.delete(id);
      optimisticUserMessageIdsBySession.delete(id);
      submittedComposerDrafts.get(id)?.resolveAbort?.(false);
      submittedComposerDrafts.delete(id);
    },
    forgetRetiredAssistant,
    submittedComposerDrafts,
    pendingSessionConfigurations,
    sessionConfigurationFlushes,
    beginNavigationIntent: () => navigationIntents.begin(),
    navigationIntentIsCurrent: (intent) => navigationIntents.isCurrent(intent),
    newSessionScopeKey: (projectPath) =>
      normalizeProjectPath(projectPath) ?? "<temporary>",
    latestSessionInScope: (sessions, projectPath, sessionMeta) =>
      sessions
        .filter((session) => sessionMatchesProject(session, projectPath))
        .sort((a, b) => {
          const aUpdated = Date.parse(a.updatedAt);
          const bUpdated = Date.parse(b.updatedAt);
          const aTime = Number.isFinite(aUpdated) ? aUpdated : 0;
          const bTime = Number.isFinite(bUpdated) ? bUpdated : 0;
          return bTime - aTime || b.id.localeCompare(a.id);
        })
        .find((session) => !sessionIsArchived(session.id, sessionMeta)),
    liveMessageCountForSession: (id, state) =>
      state.activeSessionId === id
        ? state.messages.length
        : sessionTranscriptCache.get(id)?.length ??
          state.retainedTranscripts[id]?.length ??
          0,
    cacheSessionTranscript,
    loadSessionDetail,
    loadFullSessionMessages,
    insertOptimisticUserMessage,
    retractOptimisticUserMessage,
    cacheBackgroundTranscriptEvent,
    mergeSessionConfiguration: (current, next) => {
      if (!current) return next;
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(next)) {
        if (value !== undefined) merged[key] = value;
      }
      return merged as SessionConfiguration;
    },
    queueWorkspaceAlignment,
    beginSessionSelection: (id, intent) => {
      const selection = { id, intent };
      pendingSessionSelection = selection;
      lastSessionSelection = selection;
      return selection;
    },
    isCurrentSessionSelection: (selection) =>
      pendingSessionSelection === selection,
    isSessionSelectionPending: (sessionId) =>
      sessionId === undefined ? pendingSessionSelection !== null : pendingSessionSelection?.id === sessionId,
    clearSessionSelection: (selection) => {
      if (pendingSessionSelection === selection) pendingSessionSelection = null;
    },
    isSessionSelectionForIntent: (intent) =>
      lastSessionSelection?.intent === intent && navigationIntents.isCurrent(intent),
    recordToolStart,
    getToolStart: (toolCallId) => toolStartsByCallId.get(toolCallId),
    removeToolStart: (toolCallId) => toolStartsByCallId.delete(toolCallId),
    optimisticUserMessageIds: (sessionId) =>
      optimisticUserMessageIdsBySession.get(sessionId) ?? emptyOptimisticMessageIds,
    forgetOptimisticUserMessage,
    nextPlanSyncGeneration: (sessionId) => {
      const next = (planSyncGenerations.get(sessionId) ?? 0) + 1;
      planSyncGenerations.set(sessionId, next);
      return next;
    },
    planSyncGeneration: (sessionId) => planSyncGenerations.get(sessionId) ?? 0,
  };
}

export function sessionMessagesCoverLiveTail(
  durable: UiMessage[],
  live: UiMessage[] | undefined,
): boolean {
  return durableCoversLiveSessionMessages(durable, live);
}
