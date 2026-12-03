import { samePageValue } from "../../lib/transcript-reading";
import type {
  ContextCompactionRecord,
  ContextCompactionProgress,
  GroupChatRole,
  SessionDetail,
  SessionSummary,
  UiMessage,
} from "@asterdesk/shared";
import {
  contextCompactionMark,
  transcriptCompactionMarks,
  mergeCompactionMark,
  initialThinkingLevelForBinding,
  modelIdsMatch,
  normalizeMode,
} from "@asterdesk/shared";
import { api } from "../../lib/api";
import { scheduleHomeDraftAdopt } from "../../lib/composer-draft-cache";
import {
  commitForkedSessionState,
  forkedSessionMessages,
  FORKED_SESSION_WINDOW,
} from "../../lib/session-fork";
import { EMPTY_SESSION_WINDOW } from "../../lib/session-create";
import { inheritedSessionModelBinding } from "../../lib/session-model";
import {
  clearSessionPanes,
  retainSessionPane,
} from "../../lib/session-panes";
import {
  sessionIsArchived,
  sessionIsPinned,
} from "../../lib/sidebar-preferences";
import type { SessionMeta } from "../../lib/sidebar-preferences";
import type { AppState, DraftSessionConfiguration } from "../app-state";
import type { SessionRuntime } from "./session-runtime";
import type { StoreAccess } from "../slices/types";
import { switchWorkPanelSession } from "../slices/work-panel-slice";

export type PersistSessionOptions = {
  intent?: number;
  projectPath?: string | null;
  draftConfiguration?: DraftSessionConfiguration | null;
  conversationKind?: "direct" | "group";
  groupRoles?: GroupChatRole[];
};

export type SessionCoordination = {
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  rememberSessionCompactions: (
    sessionId: string,
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
          compactionProgress?: ContextCompactionProgress;
        }
      | null
      | undefined,
  ) => void;
  refreshSessionCompactions: (sessionId: string) => Promise<void>;
  commitForkedSession: (
    session: SessionDetail,
    options: {
      activate: boolean;
      clearError?: boolean;
      sideAskParent?: SessionMeta["sideAskParent"];
    },
  ) => void;
  persistSessionAndSelect: (
    options?: PersistSessionOptions,
  ) => Promise<string | null>;
  materializeDraftSession: (intent?: number) => Promise<string | null>;
};

export type SessionCoordinationDependencies = StoreAccess & {
  runtime: SessionRuntime;
  decorateSessions: (
    sessions: SessionSummary[],
    meta: AppState["sessionMeta"],
  ) => SessionSummary[];
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  untitledTaskTitle: () => string;
};

export function createSessionCoordination({
  get,
  set,
  runtime,
  decorateSessions,
  withoutRecordKey,
  untitledTaskTitle,
}: SessionCoordinationDependencies): SessionCoordination {
  function flushPendingSessionConfiguration(sessionId: string): Promise<void> {
    const active = runtime.sessionConfigurationFlushes.get(sessionId);
    if (active) return active;
    if (get().runningSessions[sessionId]) return Promise.resolve();

    const flush = (async () => {
      let failed = false;
      while (!get().runningSessions[sessionId]) {
        const config = runtime.pendingSessionConfigurations.get(sessionId);
        if (!config) break;
        try {
          const result = await api.configureSession(sessionId, config);
          if (runtime.pendingSessionConfigurations.get(sessionId) === config) {
            runtime.pendingSessionConfigurations.delete(sessionId);
          }
          set((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === sessionId
                ? {
                    ...result.session,
                    pinned: sessionIsPinned(sessionId, state.sessionMeta),
                    archived: sessionIsArchived(sessionId, state.sessionMeta),
                  }
                : session,
            ),
            planningStates: {
              ...state.planningStates,
              [sessionId]:
                result.session.mode === "plan" ? "planning" : "inactive",
            },
          }));
        } catch (error) {
          get().showToast(
            error instanceof Error ? error.message : String(error),
            { variant: "error" },
          );
          void get().refreshSessions();
          if (runtime.pendingSessionConfigurations.get(sessionId) !== config) {
            continue;
          }
          failed = true;
          break;
        }
      }
      return failed;
    })();
    const settled = flush.then(() => undefined);
    runtime.sessionConfigurationFlushes.set(sessionId, settled);
    void flush.then((failed) => {
      if (runtime.sessionConfigurationFlushes.get(sessionId) === settled) {
        runtime.sessionConfigurationFlushes.delete(sessionId);
      }
      if (
        !failed &&
        runtime.pendingSessionConfigurations.has(sessionId) &&
        !get().runningSessions[sessionId]
      ) {
        void flushPendingSessionConfiguration(sessionId);
      }
    });
    return settled;
  }

  function compactionMarksFrom(
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
          compactionProgress?: ContextCompactionProgress;
        }
      | null
      | undefined,
  ): ReturnType<typeof contextCompactionMark>[] {
    const records =
      session?.compactions ??
      (session?.compaction ? [session.compaction] : []);
    return records.reduce<ReturnType<typeof contextCompactionMark>[]>(
      (result, record) => {
        const mark = contextCompactionMark(record);
        const duplicate = result.findIndex(
          (existing) =>
            existing.id === mark.id ||
            (existing.throughMessageId === mark.throughMessageId &&
              existing.generation === mark.generation),
        );
        if (duplicate >= 0) result.splice(duplicate, 1);
        result.push(mark);
        return result;
      },
      [],
    );
  }

  function rememberSessionCompactions(
    sessionId: string,
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
          compactionProgress?: ContextCompactionProgress;
        }
      | null
      | undefined,
  ): void {
    // During a live compaction, a session detail refresh can briefly arrive
    // without either compaction field while the durable checkpoint is still
    // being written. Treat that as an incomplete snapshot; clearing the
    // existing marks here made the transcript lose its compaction row exactly
    // when the post-compression tool stream was being rendered.
    const hasCompactionField = Boolean(
      session &&
      (Object.prototype.hasOwnProperty.call(session, "compactions") ||
        Object.prototype.hasOwnProperty.call(session, "compaction") ||
        Object.prototype.hasOwnProperty.call(session, "compactionProgress")),
    );
    if (!hasCompactionField && sessionId in get().sessionCompactions) return;
    const incoming = transcriptCompactionMarks(compactionMarksFrom(session), session?.compactionProgress);
    // A detail read may finish after newer live events. Merge by row identity;
    // completion and newer attempts win over stale progress snapshots.
    const marks = incoming.reduce((all, mark) => mergeCompactionMark(all, mark),
      get().sessionCompactions[sessionId] ?? []);
    if (samePageValue(get().sessionCompactions[sessionId] ?? [], marks)) return;
    set((state) => ({
      sessionCompactions:
        marks.length > 0
          ? { ...state.sessionCompactions, [sessionId]: marks }
          : withoutRecordKey(state.sessionCompactions, sessionId),
    }));
  }

  /**
   * Reconcile the live checkpoint list with what the host persisted.
   *
   * `compaction_end` is the fast path, but a renderer that missed or raced the
   * event kept the transcript without the row until the session was reopened.
   * The host appends the record before it emits that event, so one bounded read
   * returns the authoritative list. Its message page is deliberately unused: it
   * must not touch the transcript cache.
   */
  async function refreshSessionCompactions(sessionId: string): Promise<void> {
    try {
      const detail = await api.getSession(sessionId, { messageLimit: 1 });
      if (!detail.session) return;
      rememberSessionCompactions(sessionId, detail.session);
    } catch {
      // A later session load stays authoritative; a failed read must not clear
      // the marks the live event already installed.
    }
  }

  function commitForkedSession(
    session: SessionDetail,
    options: {
      activate: boolean;
      clearError?: boolean;
      sideAskParent?: SessionMeta["sideAskParent"];
    },
  ): void {
    const { messages: _forkedMessages, ...summary } = session;
    const messages = forkedSessionMessages(session);
    const historyWindow = {
      messageStart: session.messageStart ?? FORKED_SESSION_WINDOW.messageStart,
      hasMoreBefore: session.hasMoreBefore ?? FORKED_SESSION_WINDOW.hasMoreBefore,
      ...(session.messageStart !== undefined ? { contentLimited: true } : {}),
    };
    runtime.cacheSessionTranscript(summary.id, messages, historyWindow);
    // Publish the checkpoint before the activating commit exposes the rows. The
    // marks must already be in state when the transcript is revealed, or the
    // compaction rows drop in one frame after the reveal and push every
    // painted row up by their height.
    rememberSessionCompactions(summary.id, session);
    set((current) => {
      const commit = commitForkedSessionState(current, summary, {
        activate: options.activate,
      });
      const sessionMeta = options.sideAskParent
        ? {
            ...current.sessionMeta,
            [summary.id]: {
              ...(current.sessionMeta[summary.id] ?? {}),
              sideAskParent: options.sideAskParent,
            },
          }
        : current.sessionMeta;
      const shared: Partial<AppState> = {
        sessionMeta,
        sessions: decorateSessions(commit.sessions, sessionMeta),
        sessionHistory: {
          ...current.sessionHistory,
          [summary.id]: historyWindow,
        },
        planningStates: {
          ...current.planningStates,
          [summary.id]: summary.mode === "plan" ? "planning" : "inactive",
        },
        ...(options.clearError && options.activate ? { error: null, errorCode: null } : {}),
      };
      if (!commit.activated) return shared;
      return {
        ...switchWorkPanelSession(current, summary.id),
        ...shared,
        ...retainSessionPane(current, summary.id, messages),
        activeSessionId: summary.id,
        messages,
        page: "chat" as const,
        isRunning: false,
        navStack: commit.navStack as AppState["navStack"],
        navIndex: commit.navIndex,
      };
    });
    void get().restorePendingPlan(summary.id);
  }

  function revealEmptyCreatingSession(intent: number): void {
    if (!runtime.navigationIntentIsCurrent(intent)) return;
    set((state) => {
      if (
        !state.activeSessionId &&
        state.page === "chat" &&
        state.messages.length === 0 &&
        state.retainedSessionIds.length === 0
      ) {
        return {};
      }
      return {
        ...switchWorkPanelSession(state, undefined),
        ...clearSessionPanes(),
        activeSessionId: undefined,
        selectingSessionId: undefined,
        messages: [],
        page: "chat" as const,
        isRunning: false,
      };
    });
  }

  function commitCreatedEmptySession(
    summary: SessionSummary,
    options: { activate: boolean },
  ): void {
    const messages: UiMessage[] = [];
    runtime.cacheSessionTranscript(summary.id, messages, EMPTY_SESSION_WINDOW);
    if (options.activate) scheduleHomeDraftAdopt(summary.id);
    set((current) => {
      const commit = commitForkedSessionState(current, summary, {
        activate: options.activate,
      });
      const shared: Partial<AppState> = {
        sessions: decorateSessions(commit.sessions, current.sessionMeta),
        sessionHistory: {
          ...current.sessionHistory,
          [summary.id]: EMPTY_SESSION_WINDOW,
        },
        planningStates: {
          ...current.planningStates,
          [summary.id]: summary.mode === "plan" ? "planning" : "inactive",
        },
      };
      if (!commit.activated) return shared;
      return {
        ...switchWorkPanelSession(current, summary.id),
        ...shared,
        ...retainSessionPane(current, summary.id, messages),
        activeSessionId: summary.id,
        selectingSessionId: undefined,
        draftConfiguration: null,
        messages,
        page: "chat" as const,
        isRunning: current.runningSessions[summary.id] ?? false,
        navStack: commit.navStack as AppState["navStack"],
        navIndex: commit.navIndex,
      };
    });
  }

  async function persistSessionAndSelect(
    options: PersistSessionOptions = {},
  ): Promise<string | null> {
    const active = options.intent ?? runtime.beginNavigationIntent();
    const state = get();
    const settings = state.settings;
    const projectPath =
      options && "projectPath" in options
        ? options.projectPath
        : state.workspace?.path ?? null;
    const draftConfig =
      options && "draftConfiguration" in options
        ? options.draftConfiguration
        : state.draftConfiguration;
    const inherited = inheritedSessionModelBinding({
      draft: draftConfig,
      settings,
      providers: state.providers,
    });
    const defaultProvider = state.providers.find(
      (provider) => provider.id === inherited.providerId,
    );
    const inheritedBinding = defaultProvider?.models.find((candidate) =>
      modelIdsMatch(candidate.id, inherited.modelId ?? ""),
    );
    const defaultThinkingLevel = initialThinkingLevelForBinding(
      inheritedBinding,
      defaultProvider?.supportedThinkingLevels,
    );
    const previousSessionId = state.activeSessionId;
    revealEmptyCreatingSession(active);
    let created: Awaited<ReturnType<typeof api.createSession>>;
    try {
      created = await api.createSession({
        // A group chat is identified by who is in it; the generic untitled title
        // made every room look like an empty task in the sidebar.
        title: options.groupRoles?.length
          ? options.groupRoles.map((role) => role.displayName.trim()).join(" · ")
          : untitledTaskTitle(),
        mode: draftConfig?.mode ?? normalizeMode(settings?.defaultMode),
        thinkingLevel: draftConfig?.thinkingLevel ?? defaultThinkingLevel,
        permissionMode: draftConfig?.permissionMode,
        providerId: inherited.providerId,
        modelId: inherited.modelId,
        projectPath: projectPath ?? undefined,
        ...(options.conversationKind ? { conversationKind: options.conversationKind } : {}),
        ...(options.groupRoles ? { groupRoles: options.groupRoles } : {}),
      });
    } catch (error) {
      if (previousSessionId && runtime.navigationIntentIsCurrent(active)) {
        void get().selectSession(previousSessionId, {
          navigationIntent: active,
        });
      }
      throw error;
    }
    const sessionId = created.session.id;
    if (!runtime.navigationIntentIsCurrent(active)) {
      commitCreatedEmptySession(created.session, { activate: false });
      return null;
    }
    commitCreatedEmptySession(created.session, { activate: true });
    return sessionId;
  }

  async function materializeDraftSession(
    intent?: number,
  ): Promise<string | null> {
    const state = get();
    const scopeKey = runtime.newSessionScopeKey(state.workspace?.path ?? null);
    const pending = runtime.pendingNewSessionRequests.get(scopeKey);
    if (pending) {
      await pending;
      const activeId = get().activeSessionId;
      if (activeId) return activeId;
    }
    return persistSessionAndSelect({ intent });
  }

  return {
    flushPendingSessionConfiguration,
    rememberSessionCompactions,
    refreshSessionCompactions,
    commitForkedSession,
    persistSessionAndSelect,
    materializeDraftSession,
  };
}
