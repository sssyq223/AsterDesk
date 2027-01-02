import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import { configureSessionModel } from "../runtime/session-model-selection";
import { mergePagedSessionMessages } from "../../lib/session-transcript";
import { mergeTaskSlot, staleTaskSlot } from "../../lib/task-slot";
import { visibleAfterSessionDeletion } from "../../lib/session-deletion";
import { hasContextEstimate } from "../../lib/context-usage-snapshot";
import {
  boundTranscriptToConversationPage,
  preserveTranscriptPaintAhead,
  transcriptViewMessages,
  TRANSCRIPT_CONVERSATION_PAGE_SIZE,
} from "../../lib/transcript-reading";
import i18n from "i18next";
import { transcriptCompactionMarks } from "@asterdesk/shared";
import type {
  Mode,
  PlanProposal,
  ProposalKind,
  SessionDetail,
  SessionSummary,
  UiMessage,
} from "@asterdesk/shared";
import {
  isActivePlanExecution,
  isPendingPlan,
  latestPlanProposal,
  terminalizeMissingPlan,
} from "../../lib/plan-mode-state";
import {
  EMPTY_SESSION_WINDOW,
  sessionIsReusableEmpty,
} from "../../lib/session-create";
import {
  pinnedSessionModelBinding,
  sessionNeedsModelPin,
} from "../../lib/session-model";
import {
  retainSessionPane,
} from "../../lib/session-panes";
import {
  isRemoteProjectPath,
  normalizeProjectPath,
  projectPathsForNewSessions,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import {
  sessionIsArchived,
  sessionIsPinned,
  type SessionMeta,
} from "../../lib/sidebar-preferences";
import { api } from "../../lib/api";
import { canUseSessionExperts, isLocalExpertSession, isUnboundSession } from "../../lib/session-experts";
import type { PersistSessionOptions } from "../runtime/session-coordination";
import { createRefreshCoordinator } from "../../lib/refresh-coordinator";
import { clearSessionPermissions } from "../../lib/pending-permissions";
import {
  applyOptimisticSessionConfiguration,
} from "../../lib/session-thinking";
import {
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
} from "../../lib/session-transcript";
import type {
  AppState,
  NavigationOptions,
  PendingPlanRefreshResult,
  SessionHistoryWindow,
} from "../app-state";
import {
  type SessionConfiguration,
  type SessionRuntime,
} from "../runtime/session-runtime";
import type { StoreAccess } from "./types";
import { refreshSessionTranscript } from "../runtime/plugin-session-refresh";
import { switchWorkPanelSession } from "./work-panel-slice";

export type SessionSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  decorateSessions: (
    sessions: SessionSummary[],
    meta: Record<string, SessionMeta>,
  ) => SessionSummary[];
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  sessionModeForPlanningState: (
    state: AppState["planningStates"][string],
    kind: ProposalKind | undefined,
  ) => Mode;
  openPlanArtifact: (
    proposal: PlanProposal,
    openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
    pluginViews: AppState["pluginViews"],
  ) => void;
  rememberSessionCompactions: (
    sessionId: string,
    session:
      | {
          compaction?: import("@asterdesk/shared").ContextCompactionRecord;
          compactions?: import("@asterdesk/shared").ContextCompactionRecord[];
        }
      | null
      | undefined,
  ) => void;
  commitForkedSession: (
    session: SessionDetail,
    options: {
      activate: boolean;
      clearError?: boolean;
      sideAskParent?: SessionMeta["sideAskParent"];
    },
  ) => void;
  persistCurrentSidebar: () => void;
  persistSessionAndSelect: (options: PersistSessionOptions) => Promise<string | null>;
};

export function createSessionSlice({
  get,
  set,
  runtime,
  flushPendingSessionConfiguration,
  decorateSessions,
  withoutRecordKey,
  sessionModeForPlanningState,
  openPlanArtifact,
  rememberSessionCompactions,
  commitForkedSession,
  persistCurrentSidebar,
  persistSessionAndSelect,
}: SessionSliceDependencies): Pick<
  AppState,
  | "refreshSessions"
  | "refreshSessionTranscript"
  | "restorePendingPlan"
  | "refreshPlanCheckpoints"
  | "prefetchSession"
  | "selectSession"
  | "newSession"
  | "forkSession"
  | "forkAssistantMessage"
  | "sideAskAssistantMessage"
  | "configureSideAsk"
  | "configureActiveSession"
  | "abortSession"
  | "retryNow"
> {
  // Claim synchronously, before navigation or IPC, across every fork entry point.
  const pendingForks = new Map<string, symbol>();
  function beginFork(id: string | undefined, sideAsk = false): (() => void) | undefined {
    const state = get();
    if (!id || !state.sessions.some((session) => session.id === id)) {
      state.showToast(i18n.t("errors.sessionNotFound"), { variant: "error" });
      return;
    }
    if (pendingForks.has(id)) {
      state.showToast(i18n.t("chat.forkPending"), { variant: "info" });
      return;
    }
    // UiMessage has no durable turn id: Host validates completed-turn membership.
    // A persisted intermediate assistant row is NOT evidence of a settled turn.
    if (!sideAsk && (state.runningSessions[id] || state.agentStatuses[id]?.isRunning ||
        (state.activeSessionId === id && state.isRunning))) {
      state.showToast(i18n.t("errors.AGENT_BUSY"), { variant: "info" });
      return;
    }
    const token = Symbol(id);
    pendingForks.set(id, token);
    set((current) => ({ pendingForkSessionIds: { ...current.pendingForkSessionIds, [id]: true } }));
    state.showToast(i18n.t("chat.forkPending"), { variant: "info" });
    return () => {
      if (pendingForks.get(id) !== token) return;
      pendingForks.delete(id);
      set((current) => ({ pendingForkSessionIds: withoutRecordKey(current.pendingForkSessionIds, id) }));
    };
  }

  function reportForkError(error: unknown): void {
    const code = (error as { code?: string; errorCode?: string })?.code ??
      (error as { errorCode?: string })?.errorCode;
    const message = code === "AGENT_BUSY" || code === "CONFLICT"
      ? i18n.t("errors.AGENT_BUSY")
      : code === "NOT_FOUND"
        ? i18n.t("chat.forkTargetMissing")
        : error instanceof Error ? error.message : String(error);
    get().showToast(message, { variant: "error" });
  }
  // Share materialization across configuration, upload preparation and sending.
  const pendingSideAskChildren = new Map<string, {
    target: AppState["sideAskPanelTarget"];
    promise: Promise<string>;
  }>();
  const pendingSideAskConfigurations = new Map<string, Promise<void>>();
  async function ensureSideAskChild(
    messageId: string,
    question = "",
    selectedText?: string,
    displayQuestion?: string,
  ): Promise<string> {
    const state = get();
    const sessionId = state.activeSessionId;
    const target = state.sideAskPanelTarget;
    const matchesTarget = target?.sessionId === sessionId && target?.messageId === messageId;
    if (matchesTarget && target.childId) {
      const child = state.sessions.find((session) => session.id === target.childId);
      const relation = child?.sideAskParent ?? state.sessionMeta[target.childId]?.sideAskParent;
      if (!child || !relation || relation.sessionId !== sessionId || relation.messageId !== messageId) {
        throw new Error(i18n.t("chat.forkTargetMissing"));
      }
      return child.id;
    }
    const key = JSON.stringify([sessionId, messageId]);
    const pending = pendingSideAskChildren.get(key);
    if (pending) {
      if (pending.target !== target) throw new Error(i18n.t("chat.forkPending"));
      return pending.promise;
    }
    const message = transcriptViewMessages(state.messages, sessionId ? state.transcriptViews[sessionId] : undefined).find((entry) => entry.id === messageId);
    if (!sessionId || !message || message.role !== "assistant" || message.status === "streaming") {
      throw new Error(i18n.t("chat.forkTargetMissing"));
    }
    const release = beginFork(sessionId, true);
    if (!release) throw new Error(i18n.t("chat.forkTargetMissing"));
    const panelTab = state.workPanelTabs.find((tab) => tab.kind === "sideask");
    const sourceTitle = state.sessions.find((session) => session.id === sessionId)?.title.trim() || i18n.t("chat.untitledTask");
    const sourceSelection = selectedText ?? (matchesTarget ? target.selectedText : undefined);
    const sourceDisplay = displayQuestion ?? (matchesTarget ? target.displayQuestion : undefined);
    const relation = {
      sessionId,
      messageId,
      question: question.trim(),
      title: sourceTitle,
      ...(sourceSelection ? { selectedText: sourceSelection } : {}),
      ...(sourceSelection && matchesTarget && target.selectedText === sourceSelection && target.selectedTextOccurrence != null
        ? { selectedTextOccurrence: target.selectedTextOccurrence } : {}),
      ...(sourceDisplay ? { displayQuestion: sourceDisplay } : {}),
    };
    const promise = (async () => {
      try {
        const result = await api.forkSession(
          sessionId,
          i18n.t("chat.sideAskTitle", { title: sourceTitle }),
          messageId,
          relation,
        );
        commitForkedSession(result.session, { activate: false, sideAskParent: relation });
        persistCurrentSidebar();
        // Close/reopen replaces the tab object even though its ID is stable.
        // Collapsing or selecting another tab retains the original owner.
        if (get().activeSessionId === sessionId && get().sideAskPanelTarget === target &&
          (!panelTab || get().workPanelTabs.includes(panelTab))) {
          set({ sideAskPanelTarget: { ...relation, childId: result.session.id } });
        }
        return result.session.id;
      } finally {
        pendingSideAskChildren.delete(key);
        release();
      }
    })();
    pendingSideAskChildren.set(key, { target, promise });
    return promise;
  }

  async function forkAssistantMessageIntoBranch(messageId: string): Promise<boolean> {
    const state = get();
    const sessionId = state.activeSessionId;
    const release = beginFork(sessionId);
    if (!release || !sessionId) return false;
    try {
      const message = transcriptViewMessages(state.messages, state.transcriptViews[sessionId])
        .find((candidate) => candidate.id === messageId);
      const source = state.sessions.find((session) => session.id === sessionId);
      if (!message || message.role !== "assistant" || message.status === "streaming" || !source) {
        throw new Error(i18n.t("chat.forkTargetMissing"));
      }
      const intent = runtime.beginNavigationIntent();
      const sourceTitle = source.title.trim() || i18n.t("chat.untitledTask");
      const result = await api.forkSession(
        sessionId, i18n.t("nav.branchTitle", { title: sourceTitle }), messageId,
      );
      commitForkedSession(result.session, {
        activate: runtime.navigationIntentIsCurrent(intent),
        clearError: true,
      });
      return true;
    } catch (error) {
      reportForkError(error);
      return false;
    } finally {
      release();
    }
  }
  const refreshSessionList = createRefreshCoordinator(async () => {
    const result = await api.listSessions();
    let importedSideAskMeta = false;
    set((state) => {
      let sessionMeta = state.sessionMeta;
      for (const session of result.sessions) {
        if (!session.sideAskParent) continue;
        if (sessionMeta === state.sessionMeta) sessionMeta = { ...state.sessionMeta };
        sessionMeta[session.id] = {
          ...(sessionMeta[session.id] ?? {}),
          sideAskParent: session.sideAskParent,
        };
        importedSideAskMeta = true;
      }
      return {
        sessionMeta,
        sessions: decorateSessions(visibleAfterSessionDeletion(result.sessions, state.sessionDeletionStates), sessionMeta),
      };
    });
    if (importedSideAskMeta) persistCurrentSidebar();
    get().scanSessionAutoArchive({ runningSessionIds: result.runningSessionIds });
    return result;
  });

  return {
    refreshSessions: async (options) => {
      const previousSessions = get().sessions;
      const sessions = await refreshSessionList();
      if (options?.revealImportedProjects) {
        get().restoreProjects(
          projectPathsForNewSessions(previousSessions, sessions.sessions),
        );
      }
    },

    refreshSessionTranscript: (id) => refreshSessionTranscript(
      { get, set, runtime, withoutRecordKey, rememberSessionCompactions }, id,
    ),

    restorePendingPlan: async (sessionId) => {
      if (!sessionId) return "unavailable";
      const generation = runtime.nextPlanSyncGeneration(sessionId);
      try {
        const result = await api.pendingPlans(sessionId);
        if (generation !== runtime.planSyncGeneration(sessionId) ||
          !get().sessions.some((session) => session.id === sessionId) ||
          staleTaskSlot(get().taskSlots?.[sessionId], result.taskSlot)) return "unavailable";
        const existingCheckpoint = get().planCheckpoints[sessionId];
        const wasPending = existingCheckpoint?.status === "pending";
        const proposal =
          result.checkpoint ?? latestPlanProposal(result.plans, sessionId);
        const durableMode = get().sessions.find(
          (session) => session.id === sessionId,
        )?.mode;
        const nextState =
          result.state ??
          (proposal?.status === "pending"
            ? "awaiting_approval"
            : durableMode === "plan" || durableMode === "goal"
              ? "planning"
              : "inactive");
        const nextKind: ProposalKind | undefined =
          result.kind ??
          proposal?.kind ??
          (durableMode === "plan" || durableMode === "goal"
            ? durableMode
            : undefined);
        const checkpoint =
          proposal ??
          (existingCheckpoint?.status === "pending" &&
          nextState === "awaiting_approval"
            ? existingCheckpoint
            : terminalizeMissingPlan(existingCheckpoint, nextState));
        const activeProposal =
          nextState === "awaiting_approval" && isPendingPlan(checkpoint)
            ? checkpoint
            : undefined;
        const executionActive = result.taskSlot === undefined
          ? isActivePlanExecution(checkpoint)
          : result.taskSlot?.phase === "queued" || result.taskSlot?.phase === "running";
        const previousSlot = get().taskSlots?.[sessionId];
        const planRunSettled = Boolean(activeProposal || executionActive || wasPending ||
          previousSlot?.phase === "queued" || previousSlot?.phase === "running");
        set((state) => ({
          taskSlots: mergeTaskSlot(state.taskSlots, sessionId, result.taskSlot),
          planningStates: {
            ...state.planningStates,
            [sessionId]: nextState,
          },
          planCheckpoints: checkpoint
            ? { ...state.planCheckpoints, [sessionId]: checkpoint }
            : state.planCheckpoints,
          pendingPlans: activeProposal
            ? { ...state.pendingPlans, [sessionId]: activeProposal }
            : withoutRecordKey(state.pendingPlans, sessionId),
          runningSessions: planRunSettled
            ? { ...state.runningSessions, [sessionId]: executionActive }
            : state.runningSessions,
          isRunning:
            state.activeSessionId === sessionId && planRunSettled
              ? executionActive
              : state.isRunning,
          sessions: state.sessions.map((session) =>
            session.id === sessionId
              ? {
                  ...session,
                  mode: sessionModeForPlanningState(nextState, nextKind),
                }
              : session,
          ),
        }));
        if (checkpoint && activeProposal) {
          openPlanArtifact(
            checkpoint,
            get().openWorkPanelTabForSession,
            get().pluginViews,
          );
        }
        return activeProposal ? "pending" : "terminal";
      } catch {
        return "unavailable";
      }
    },

    refreshPlanCheckpoints: async () => {
      const sessionIds = get().sessions.map((session) => session.id);
      await Promise.allSettled(
        sessionIds.map((sessionId) => get().restorePendingPlan(sessionId)),
      );
    },

    prefetchSession: async (id) => {
      if (!id || get().sessionDeletionStates?.[id] === "deleted" || runtime.sessionTranscriptCache.has(id)) return;
      const detail = await runtime.loadSessionDetail(id, {
        conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE,
        contentLimit: 64 * 1024,
        toolContentLimit: 4096,
        foldedToolDetails: true,
      });
      // A warm pane reveals from these cached rows alone, so the checkpoint this
      // transcript belongs to has to be published before the click, not after
      // the detail round-trip that follows it. Otherwise the reveal paints the
      // messages and the compaction rows drop in one frame later, pushing every
      // visible row up by their height.
      if (!detail.superseded) rememberSessionCompactions(id, detail.session);
    },

    selectSession: async (id, opts) => {
      if (get().sessionDeletionStates?.[id] === "deleted") {
        if (opts?.requireExisting) throw new Error(i18n.t("sessionCollaboration.sessionMissing"));
        return;
      }
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const selection = runtime.beginSessionSelection(id, intent);
      const stateAtStart = get();
      const runningAtSelection = stateAtStart.runningSessions[id] === true;
      // A retained pane already owns its rows, reading cursor and scroll state.
      // Revalidate its durable tail without turning navigation into cold entry.
      const warmSelection = stateAtStart.retainedSessionIds.includes(id) && Boolean(
        (stateAtStart.activeSessionId === id ? stateAtStart.messages : stateAtStart.retainedTranscripts[id])?.length,
      );
      // Start the read with the page, not from a post-paint composer effect.
      // Never wait for it: a stalled context reader must not conceal ready rows.
      let contextSource = stateAtStart.sessions.find(session => session.id === id);
      // History navigation can precede list hydration. In that case defer the
      // status read until the detail establishes identity; do not guess a source.
      let detailContextSource: SessionSummary | undefined;
      const contextStatusAtStart = stateAtStart.agentStatuses[id];
      let preparedContext: Awaited<ReturnType<typeof api.getStatus>>["status"] | undefined;
      let committedMessages = stateAtStart.activeSessionId === id ? stateAtStart.messages : undefined;
      let contextInvalidated = false;
      let pageCommitted = false;
      const contextPatch = (state: AppState) => {
        const current = state.sessions.find(session => session.id === id) ?? detailContextSource;
        // Presentation enrichment is independent of conversational/ledger admission.
        // A settled runtime retains currentTurnId, but its prepared reader is live.
        const progress = preparedContext?.sessionId === id && !contextInvalidated &&
          runtime.navigationIntentIsCurrent(intent) && state.agentStatuses[id] === contextStatusAtStart
          ? preparedContext.compactionProgress : undefined;
        const marks = state.sessionCompactions[id];
        const merged = progress ? transcriptCompactionMarks(marks ?? [], progress) : marks;
        const presentation = merged !== marks ? { sessionCompactions: { ...state.sessionCompactions, [id]: merged! } } : {};
        const mark = marks?.findLast(mark => !mark.phase);
        if (!preparedContext || !contextSource || !current ||
          contextInvalidated || !runtime.navigationIntentIsCurrent(intent) ||
          state.agentStatuses[id] !== contextStatusAtStart ||
          state.runningSessions[id] || runningAtSelection ||
          contextStatusAtStart?.isRunning || contextStatusAtStart?.currentTurnId ||
          current.source !== contextSource.source || current.updatedAt !== contextSource.updatedAt ||
          current.messageCount !== contextSource.messageCount || current.providerId !== contextSource.providerId ||
          current.modelId !== contextSource.modelId || current.thinkingLevel !== contextSource.thinkingLevel ||
          preparedContext.sessionId !== id || preparedContext.modelId !== current.modelId ||
          preparedContext.isRunning || preparedContext.currentTurnId || !hasContextEstimate(preparedContext) ||
          (preparedContext.contextGeneration ?? 0) !== (mark?.generation ?? 0)) return presentation;
        return { ...presentation, agentStatuses: { ...state.agentStatuses, [id]: preparedContext } };
      };
      const readEntryContext = async () => {
        try {
          preparedContext = (await api.getStatus(id)).status;
          // If the page won the race, publish only against that exact projection.
          // A newer live status, navigation, model or transcript owns its own read.
          if (pageCommitted && get().activeSessionId === id && get().messages === committedMessages) {
            set(state => contextPatch(state));
          }
        } catch { /* The hook retains foreground retries; unknown is never zero. */ }
      };
      if (runningAtSelection) runtime.liveSessionTranscripts.add(id);
      if (stateAtStart.activeSessionId) {
        runtime.cacheSessionTranscript(
          stateAtStart.activeSessionId,
          stateAtStart.messages,
          stateAtStart.sessionHistory[stateAtStart.activeSessionId],
        );
      }
      set({ selectingSessionId: warmSelection ? undefined : id, page: "chat", pluginViewRef: null, error: null, errorCode: null, errorRetriable: null });

      const commitSelection = (
        messages: UiMessage[],
        revalidating: boolean,
        // A retained snapshot is only a paint-ahead copy. When the runtime copy of
        // its window is gone (cache eviction, or an abort that cached rows without
        // a window), falling back to "messageStart: 0, hasMoreBefore: false"
        // claimed the whole history was already loaded. That is what turned a
        // reselect into a full transcript: the pane rendered every cached row and
        // the pager believed there was nothing older to fetch. The store keeps the
        // same per-session window across switches, so prefer it over a closed one.
        historyWindow: SessionHistoryWindow =
          runtime.sessionHistoryCache.get(id) ??
          get().sessionHistory[id] ?? {
            messageStart: 0,
            hasMoreBefore: false,
          },
        paintAheadSource?: UiMessage[],
      ) => {
        const record = opts?.record !== false;
        const commit = (state: AppState) => {
          // An optimistic prompt can precede running/status publication. Never
          // attach the entry read to that newer request, even if the page wins.
          if (state.activeSessionId === id && committedMessages && state.messages !== committedMessages) {
            contextInvalidated = true;
          }
          const context = !revalidating ? contextPatch(state) : {};
          committedMessages = messages;
          pageCommitted = !revalidating;
          const view = state.transcriptViews[id];
          // Local clamping happens before the durable page reports its physical
          // boundary. Retain only previously displayed rows, in the same commit
          // that reveals the pane, without guessing a cursor from row counts.
          const preserved = paintAheadSource && state.retainedSessionIds.includes(id)
            ? preserveTranscriptPaintAhead(view, state.retainedTranscripts[id] ?? [],
                paintAheadSource, messages, state.sessionHistory[id])
            : view;
          return {
            ...context,
            ...(state.activeSessionId === id ? {} : switchWorkPanelSession(state, id)),
            ...retainSessionPane(state, id, messages),
            ...(preserved && preserved !== view
              ? { transcriptViews: { ...state.transcriptViews, [id]: preserved } } : {}),
            activeSessionId: id,
            error: null,
            errorCode: null,
            errorRetriable: false,
            selectingSessionId: revalidating && !warmSelection ? id : undefined,
            messages,
            sessionHistory: { ...state.sessionHistory, [id]: historyWindow },
            page: "chat" as const, pluginViewRef: null,
            isRunning: state.runningSessions[id] ?? false,
          };
        };
        if (!record) {
          set(commit);
          return;
        }
        set((state) => {
          const stack = state.navStack.slice(0, state.navIndex + 1);
          const last = stack[stack.length - 1];
          const same = last?.page === "chat" && last?.sessionId === id;
          const nextStack = same ? stack : [...stack, { page: "chat" as const, sessionId: id }].slice(-50);
          return {
            ...commit(state),
            navStack: nextStack,
            navIndex: nextStack.length - 1,
          };
        });
      };

      const alignWorkspace = async (projectPath?: string | null) => {
        // A coordinator has an internal runtime directory, not a user project.
        // Resolve durable identity before any workspace mutation (also on cold/history navigation).
        const assistant = await api.assistantSnapshot();
        if (!runtime.navigationIntentIsCurrent(intent)) return false;
        if (assistant.sessions.some(session => session.sessionId === id)) return true;
        if (projectPath) {
          if (
            !sessionMatchesProject(
              { projectPath: get().activeProjectPath },
              projectPath,
            )
          ) {
            const workspace = await get().activateProject(projectPath, {
              navigationIntent: intent,
            });
            if (!runtime.navigationIntentIsCurrent(intent)) return false;
            if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
          }
        } else if (get().workspace) {
          await get().clearProject({ navigationIntent: intent });
          if (!runtime.navigationIntentIsCurrent(intent)) return false;
        }
        return runtime.navigationIntentIsCurrent(intent);
      };

      try {
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        const summary = get().sessions.find((session) => session.id === id);
        const detailPromise = runtime.loadSessionDetail(id, {
          conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE,
          contentLimit: 64 * 1024,
          toolContentLimit: 4096,
          foldedToolDetails: true,
        });
        // Queue the visible page first on the shared host. The usage estimate
        // still starts in the same turn and can publish independently.
        if (contextSource) void readEntryContext();
        let detail: Awaited<typeof detailPromise> | undefined;
        if (opts?.requireExisting) {
          detail = await detailPromise;
          if (!runtime.navigationIntentIsCurrent(intent) || detail.superseded) return;
          if (!detail.session) throw new Error(i18n.t("sessionCollaboration.sessionMissing"));
        }
        const retainedMessages =
          runtime.sessionTranscriptCache.get(id) ?? get().retainedTranscripts[id];
        // Change marker: cold sessions reveal their pane before the bounded
        // transcript detail settles; the newest complete conversation page replaces it later.
        if (retainedMessages && get().activeSessionId !== id && summary) {
          // Reuse the warm projection verbatim. Only an evicted/unseen cache is
          // clamped locally; the physical response owns later page retirement.
          const paintAhead = warmSelection ? retainedMessages : boundTranscriptToConversationPage(retainedMessages);
          commitSelection(paintAhead, true, undefined, retainedMessages);
        } else if (summary && get().activeSessionId !== id) {
          // Reveal the destination pane immediately. The bounded detail request
          // continues in the background and replaces this empty snapshot in
          // one commit; keeping the empty history window closed prevents a
          // top scroll during the read from starting the old 100-row pager.
          runtime.cacheSessionTranscript(id, [], EMPTY_SESSION_WINDOW);
          commitSelection([], true, EMPTY_SESSION_WINDOW);
        }
        if (summary) {
          // Align the workspace alongside the switch instead of in front of it.
          // Awaiting the host round-trip here held the transcript commit, so the
          // composer stayed inert for as long as `workspace.set` took to answer -
          // the lag was most visible coming from a session with no project, where
          // the alignment cannot be skipped. alignWorkspace re-checks the
          // navigation intent before every write, so an overtaken switch still
          // cannot let a stale project land.
          void runtime.queueWorkspaceAlignment(() =>
            alignWorkspace(summary.projectPath).catch(() => false),
          );
        } else {
          detail = await detailPromise;
          if (!runtime.navigationIntentIsCurrent(intent) || detail.superseded) return;
          if (!contextSource && detail.session?.id === id) {
            const loaded = detail.session;
            // Publish only list metadata: detail can contain base64 message bodies,
            // navigation parents and retained compaction tails. Composer needs the
            // same identity as the status guard, not a private selection fallback.
            const bounded: SessionSummary = {
              id: loaded.id, source: loaded.source, capabilities: loaded.capabilities,
              readOnlyReason: loaded.readOnlyReason, sideAskParent: loaded.sideAskParent,
              title: loaded.title, messageCount: loaded.messageCount,
              projectPath: loaded.projectPath, modelId: loaded.modelId,
              providerId: loaded.providerId, mode: loaded.mode,
              thinkingLevel: loaded.thinkingLevel, permissionMode: loaded.permissionMode, fastMode: loaded.fastMode,
              supportsReasoning: loaded.supportsReasoning, supportsVision: loaded.supportsVision,
              supportedThinkingLevels: loaded.supportedThinkingLevels,
              updatedAt: loaded.updatedAt, createdAt: loaded.createdAt,
            };
            detailContextSource = bounded;
            contextSource = bounded;
            set(state => {
              // A concurrent list/configuration update owns its summary, including
              // a changed source. Never replace it with this older detail.
              if (!runtime.navigationIntentIsCurrent(intent) ||
                state.sessions.some(session => session.id === id) ||
                state.runningSessions[id] || state.agentStatuses[id] !== contextStatusAtStart ||
                contextStatusAtStart?.isRunning || contextStatusAtStart?.currentTurnId) return {};
              return { sessions: decorateSessions([...state.sessions, bounded], state.sessionMeta) };
            });
            void readEntryContext();
          }
          // The project path only arrives with the detail, so this alignment
          // cannot start earlier - but it still must not gate the commit.
          void runtime.queueWorkspaceAlignment(() =>
            alignWorkspace(detail?.session?.projectPath).catch(() => false),
          );
        }

        const cachedMessages = runtime.sessionTranscriptCache.get(id);
        if (
          cachedMessages &&
          !warmSelection &&
          (cachedMessages.length > 0 || retainedMessages) &&
          runtime.navigationIntentIsCurrent(intent)
        ) {
          runtime.cacheSessionTranscript(
            id,
            cachedMessages,
            runtime.sessionHistoryCache.get(id),
          );
          commitSelection(
            cachedMessages,
            true,
            runtime.sessionHistoryCache.get(id),
          );
        }

        if (!detail) {
          detail = await detailPromise;
        }
        if (!runtime.navigationIntentIsCurrent(intent) || detail.superseded) {
          return;
        }
        if (opts?.assistantReportIds?.length && !detail.session) {
          throw new Error(i18n.t("notifications.actionFailed"));
        }
        const historyWindow = detail.session
          ? {
              messageStart: detail.session.messageStart ?? 0,
              hasMoreBefore: detail.session.hasMoreBefore === true,
              contentLimited: true,
            }
          : { messageStart: 0, hasMoreBefore: false };
        const currentState = get();
        // A completed turn must be read from the durable session detail. A
        // renderer cache is eligible for merging only while the same session
        // still has a live turn; otherwise an old branch tail can reappear on
        // a later reselect after the provider has gone idle.
        const liveTurn =
          runningAtSelection ||
          currentState.runningSessions[id] === true ||
          currentState.agentStatuses[id]?.isRunning === true;
        const liveMessages =
          liveTurn
            ? currentState.activeSessionId === id
              ? currentState.messages
              : runtime.sessionTranscriptCache.get(id) ??
                currentState.retainedTranscripts[id]
            : undefined;
        const selectedMessages = detail.session
          ? liveMessages
            ? mergePagedSessionMessages(detail.session.messages ?? [], liveMessages)
            : detail.session.messages ?? []
          : liveMessages ?? [];
        if (detail.session) {
          runtime.cacheSessionTranscript(id, selectedMessages, historyWindow);
        }
        // Publish the checkpoint before ending the loading phase. Otherwise a
        // ready transcript can briefly be mistaken for an uncompacted session.
        rememberSessionCompactions(id, detail.session);
        commitSelection(selectedMessages, false, historyWindow);
        if (
          currentState.runningSessions[id] !== true &&
          durableCoversLiveSessionMessages(detail.session?.messages ?? [], liveMessages)
        ) {
          runtime.liveSessionTranscripts.delete(id);
        }
        void get().restorePendingPlan(id);
        void get().acknowledgeSessionOutcome(id);
        const selected = get().sessions.find((session) => session.id === id);
        if (
          selected &&
          !opts?.skipModelPin &&
          sessionNeedsModelPin(selected) &&
          get().pendingPlans[id]?.status !== "pending"
        ) {
          const pin = pinnedSessionModelBinding({
            session: selected,
            messages: selectedMessages,
            settings: get().settings,
            providers: get().providers,
          });
          if (pin.providerId && pin.modelId) {
            set((state) => ({
              sessions: state.sessions.map((session) =>
                session.id === id
                  ? applyOptimisticSessionConfiguration(session, pin)
                  : session,
              ),
            }));
            if (get().activeSessionId === id) {
              void get().configureActiveSession({
                mode: selected.mode,
                providerId: pin.providerId,
                modelId: pin.modelId,
                thinkingLevel: selected.thinkingLevel,
              });
            } else {
              void api.configureSession(id, {
                mode: selected.mode,
                providerId: pin.providerId,
                modelId: pin.modelId,
              });
            }
          }
        }
        // Only explicit report opens may acknowledge these exact, pre-load IDs.
        for (const notificationId of opts?.assistantReportIds ?? []) {
          if (!runtime.navigationIntentIsCurrent(intent) || get().activeSessionId !== id || get().page !== "chat") break;
          const report = get().notifications.find((item) => item.id === notificationId);
          if (report?.assistantReport && report.sessionId === id && !report.readAt) {
            await get().markNotificationRead(notificationId);
          }
        }
      } finally {
        if (runtime.isCurrentSessionSelection(selection)) {
          runtime.clearSessionSelection(selection);
          set((state) =>
            state.selectingSessionId === id
              ? { selectingSessionId: undefined }
              : {},
          );
        }
      }
    },

    newSession: async (options) => {
      const requestedProjectPath =
        options && "projectPath" in options
          ? options.projectPath ?? null
          : null;
      if (isRemoteProjectPath(requestedProjectPath)) return;
      const scopeKey = runtime.newSessionScopeKey(requestedProjectPath);
      const binding = options?.binding;
      if (binding && !canUseSessionExperts()) throw new Error(i18n.t("nav.expertCreateFailed"));
      const bindingKey = binding && JSON.stringify([binding.pluginId, binding.expertId, binding.boundVersion]);
      const pending = runtime.pendingNewSessionRequests.get(scopeKey);
      if (pending && pending.bindingKey === bindingKey && runtime.navigationIntentIsCurrent(pending.intent)) {
        await pending.request;
        return;
      }

      const intent = runtime.beginNavigationIntent();
      const request = (async () => {
        if (
          requestedProjectPath &&
          !sessionMatchesProject(
            { projectPath: get().activeProjectPath },
            requestedProjectPath,
          )
        ) {
          const workspace = await get().activateProject(requestedProjectPath, {
            navigationIntent: intent,
          });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
        }
        if (requestedProjectPath === null && get().workspace) {
          await get().clearProject({ navigationIntent: intent });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
        }

        // An expert always starts a separate conversation. A plain New Chat
        // must not silently adopt a persisted expert, even with no messages.
        const emptyCandidate = () => {
          const state = get();
          const latest = runtime.latestSessionInScope(state.sessions, requestedProjectPath, state.sessionMeta);
          return latest && sessionIsReusableEmpty(latest, {
            running: state.runningSessions[latest.id] === true,
            liveMessageCount: runtime.liveMessageCountForSession(latest.id, state),
            submitted: runtime.submittedComposerDrafts.has(latest.id),
          }) ? latest : undefined;
        };
        const latest = !binding && emptyCandidate();
        if (latest && (!canUseSessionExperts() || isLocalExpertSession(latest))) {
          const reusable = !canUseSessionExperts() || await isUnboundSession(latest.id);
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (reusable && emptyCandidate()?.id === latest.id) {
            if (get().activeSessionId === latest.id && get().page === "chat") return;
            await get().selectSession(latest.id, { navigationIntent: intent });
            return;
          }
        }

        await persistSessionAndSelect({
          intent,
          projectPath: requestedProjectPath,
          binding,
          draftConfiguration: null,
        });
      })();
      runtime.pendingNewSessionRequests.set(scopeKey, { request, intent, bindingKey });
      try {
        await request;
      } finally {
        if (runtime.pendingNewSessionRequests.get(scopeKey)?.request === request) {
          runtime.pendingNewSessionRequests.delete(scopeKey);
        }
      }
    },

    forkSession: async (id) => {
      const release = beginFork(id);
      if (!release) return;
      try {
        const intent = runtime.beginNavigationIntent();
        const state = get();
        const source = state.sessions.find((session) => session.id === id)!;
        if (source.projectPath) {
          if (!sessionMatchesProject({ projectPath: state.activeProjectPath }, source.projectPath)) {
            const workspace = await get().activateProject(source.projectPath, { navigationIntent: intent });
            if (!runtime.navigationIntentIsCurrent(intent)) return;
            if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
          }
        } else if (state.workspace) {
          await get().clearProject({ navigationIntent: intent });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
        }
        const sourceTitle = source.title.trim() || i18n.t("chat.untitledTask");
        const result = await api.forkSession(
          id,
          i18n.t("nav.branchTitle", { title: sourceTitle }),
        );
        commitForkedSession(result.session, {
          activate: runtime.navigationIntentIsCurrent(intent),
        });
      } catch (error) {
        reportForkError(error);
      } finally {
        release();
      }
    },

    forkAssistantMessage: async (messageId) => {
      await forkAssistantMessageIntoBranch(messageId);
    },

    sideAskAssistantMessage: async (messageId, question, selectedText, displayQuestion, options) => {
      // Snapshot files before any async work; navigation cannot retarget a send.
      const draft = options?.attachments?.length
        ? { text: question, fileReferences: options.attachments.map((attachment) => ({ ...attachment })) }
        : undefined;
      try {
        if (!question.trim()) throw new Error(i18n.t("chat.forkTargetMissing"));
        const parentId = get().activeSessionId;
        const childId = await ensureSideAskChild(messageId, question, selectedText, displayQuestion);
        // A model/mode pick may have started before the child existed.
        if (parentId) await pendingSideAskConfigurations.get(parentId);
        await pendingSideAskConfigurations.get(childId);
        return await get().sendPrompt(question, draft, childId);
      } catch (error) {
        reportForkError(error);
        return false;
      }
    },

    configureSideAsk: (sessionId, config) => {
      const ownerId = sessionId;
      const previous = pendingSideAskConfigurations.get(ownerId);
      const operation = (async () => {
        // Bind the child before waiting: navigation must not retarget queued configuration.
        let state = get();
        let child = state.sessions.find((session) => session.id === sessionId);
        let relation = child?.sideAskParent ?? state.sessionMeta[sessionId]?.sideAskParent;
        if (!relation) {
          const target = state.sideAskPanelTarget;
          if (state.activeSessionId !== sessionId || target?.sessionId !== sessionId ||
            !state.workPanelTabs.some((tab) => tab.kind === "sideask")) {
            const error = new Error(i18n.t("chat.forkTargetMissing"));
            reportForkError(error);
            throw error;
          }
          try {
            sessionId = await ensureSideAskChild(target.messageId);
          } catch (error) {
            reportForkError(error);
            throw error;
          }
          // Upload preparation must not reset a concurrent configuration.
          if (!config) {
            if (previous) await previous;
            return;
          }
        }
        if (previous) await previous;
        state = get();
        child = state.sessions.find((session) => session.id === sessionId);
        relation = child?.sideAskParent ?? state.sessionMeta[sessionId]?.sideAskParent;
        if (!child || !relation || relation.sessionId === sessionId) {
          throw new Error(i18n.t("chat.forkTargetMissing"));
        }
        // Reuse task-slot, pending-plan, security and running-session policy rules.
        // Omitting permission/fast mode preserves the child's current settings.
        await state.configureActiveSession({
          mode: config?.mode ?? child.mode,
          providerId: config?.providerId ?? child.providerId,
          modelId: config?.modelId ?? child.modelId,
          thinkingLevel: config?.thinkingLevel ?? child.thinkingLevel ?? "off",
        }, sessionId);
      })();
      const pending = operation.finally(() => {
        if (pendingSideAskConfigurations.get(ownerId) === pending) {
          pendingSideAskConfigurations.delete(ownerId);
        }
      });
      pendingSideAskConfigurations.set(ownerId, pending);
      return pending;
    },
    configureActiveSession: async (config, targetSessionId) => {
      const sessionId = targetSessionId === undefined ? get().activeSessionId : targetSessionId;
      if (!sessionId) {
        set((state) => ({
          draftConfiguration: {
            mode: config.mode,
            thinkingLevel: config.thinkingLevel,
            providerId:
              config.providerId ?? state.draftConfiguration?.providerId,
            modelId: config.modelId ?? state.draftConfiguration?.modelId,
            permissionMode:
              config.permissionMode ?? state.draftConfiguration?.permissionMode,
            fastMode: config.fastMode ?? state.draftConfiguration?.fastMode,
          },
        }));
        return;
      }
      const occupied = get().taskSlots?.[sessionId];
      const currentMode = get().sessions.find((session) => session.id === sessionId)?.mode;
      if (occupied && config.mode !== "agent" &&
        (config.mode !== currentMode || config.mode !== occupied.kind)) {
        get().showToast(i18n.t("taskSlot.occupied"), { variant: "warning" });
        return;
      }
      if (
        get().pendingPlans[sessionId]?.status === "pending" &&
        config.permissionMode === undefined
      ) return;
      if (
        get().runningSessions[sessionId] ||
        runtime.sessionConfigurationFlushes.has(sessionId)
      ) {
        const currentSession = get().sessions.find((session) => session.id === sessionId);
        if (currentSession && currentSession.mode === config.mode &&
          (!currentSession.source || currentSession.source === "desktop") &&
          !sessionId.startsWith("native-pi:") && config.permissionMode === undefined &&
          config.fastMode === undefined && config.providerId && config.modelId &&
          (config.providerId !== currentSession.providerId || config.modelId !== currentSession.modelId ||
            (config.thinkingLevel !== undefined && config.thinkingLevel !== currentSession.thinkingLevel))) {
          return configureSessionModel({ get, set, runtime, flushPendingSessionConfiguration }, sessionId, {
            providerId: config.providerId, modelId: config.modelId, thinkingLevel: config.thinkingLevel,
          });
        }
        // Policy controls carry the displayed model tuple; it is not a second model pick.
        // A projected mode or an outstanding model save cannot be sent back as live policy.
        const deferPermission = runtime.sessionConfigurationFlushes.has(sessionId) ||
          runtime.pendingSessionConfigurations.has(sessionId) || currentSession?.mode !== config.mode;
        let policy: SessionConfiguration = {
          mode: config.mode,
          ...(config.permissionMode !== undefined ? { permissionMode: config.permissionMode } : {}),
          ...(config.fastMode !== undefined ? { fastMode: config.fastMode } : {}),
        };
        if (config.permissionMode !== undefined && currentSession && !deferPermission) {
          const result = await api.configureSession(sessionId, {
            mode: currentSession.mode,
            permissionMode: config.permissionMode,
          });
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
            pendingPermissions:
              config.permissionMode === "auto"
                ? clearSessionPermissions(state.pendingPermissions, sessionId)
                : state.pendingPermissions,
          }));
          const changesBeyondPermission =
            (policy.fastMode !== undefined && policy.fastMode !== currentSession.fastMode) ||
            policy.mode !== currentSession.mode;
          if (!changesBeyondPermission) return;
          policy = { ...policy, permissionMode: undefined };
        }
        runtime.pendingSessionConfigurations.set(
          sessionId,
          runtime.mergeSessionConfiguration(
            runtime.pendingSessionConfigurations.get(sessionId),
            policy,
          ),
        );
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === sessionId
              ? applyOptimisticSessionConfiguration(session, policy)
              : session,
          ),
        }));
        return;
      }
      const payload = runtime.mergeSessionConfiguration(
        runtime.pendingSessionConfigurations.get(sessionId),
        config,
      );
      runtime.pendingSessionConfigurations.delete(sessionId);
      const result = await api.configureSession(sessionId, payload);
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
          [sessionId]: result.session.mode === "plan" ? "planning" : "inactive",
        },
      }));
    },

    retryNow: async () => {
      const sourceSessionId = get().activeSessionId;
      if (!sourceSessionId) return;
      const sourceIsVisible = () => {
        const state = get();
        return state.activeSessionId === sourceSessionId &&
          (!state.selectingSessionId || state.selectingSessionId === sourceSessionId);
      };
      try {
        const { requested } = await api.retryNow(sourceSessionId);
        if (!sourceIsVisible()) return;
        get().showToast(i18n.t(requested ? "chat.retryNowRequested" : "chat.retryNowUnavailable"), {
          variant: "info",
        });
      } catch (error) {
        if (!sourceIsVisible()) return;
        get().showToast(i18n.t("chat.retryNowFailed", {
          message: error instanceof Error ? error.message : String(error),
        }), { variant: "error" });
      }
    },

    /** Abort one session's running turn, whether or not it is the visible one. */
    abortSession: async (sessionId) => {
      if (!sessionId) return;
      try {
        await api.abort(sessionId);
      } finally {
        set((state) => ({
          isRunning:
            state.activeSessionId === sessionId ? false : state.isRunning,
          runningSessions: { ...state.runningSessions, [sessionId]: false },
        }));
      }
    },
  };
}
