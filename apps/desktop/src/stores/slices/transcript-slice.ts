import {
  boundTranscriptToConversationPage,
  TRANSCRIPT_CONVERSATION_PAGE_SIZE,
} from "../../lib/transcript-reading";
import i18n from "i18next";
import type {
  ReviewRollbackResult,
  UiMessage,
} from "@asterdesk/shared";
import { api } from "../../lib/api";
import { resolveComposerSmartStop } from "../../lib/composer-smart-stop";
import {
  clearRootPermissions,
  sessionPermissions,
} from "../../lib/pending-permissions";
import {
  mergeLiveSessionMessages,
} from "../../lib/session-transcript";
import { optimisticUserMessage } from "../../lib/session-transcript";
import { withReviewChangeState } from "../../lib/workspace-review";
import { settleStoppedAssistantMetrics } from "../../lib/context-usage";
import { toolResultPayload } from "../../lib/tool-presentation";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import { prepareTranscriptAction } from "../runtime/transcript-action";
import { recordSettledManualCompaction, releaseManualCompaction } from "../runtime/manual-compaction";
import type { StoreAccess } from "./types";

export type TranscriptSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  promptAttachmentsFromMessage: (
    attachments: UiMessage["attachments"],
  ) => NonNullable<Parameters<typeof api.prompt>[0]["attachments"]>;
  viewingSessionIdForPrompt: (
    state: Pick<AppState, "page" | "activeSessionId">,
    sessionId: string,
  ) => string | null;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
};

export function createTranscriptSlice({
  get,
  set,
  runtime,
  promptAttachmentsFromMessage,
  viewingSessionIdForPrompt,
  flushPendingSessionConfiguration,
}: TranscriptSliceDependencies): Pick<
  AppState,
  | "compactContext"
  | "retryAssistantMessage"
  | "editUserMessage"
  | "clearError"
  | "activateMessageRevision"
  | "deleteMessage"
  | "withdrawAssistantRound"
  | "rollbackWorkspaceChange"
  | "abort"
> {
  // Hold before the first await: repeated clicks must not reuse a truncated id.
  const pendingTranscriptActions = new Set<string>();
  let manualRequestId = 0;
  const withTranscriptAction = async <T>(action: () => Promise<T>, fallback: T): Promise<T> => {
    const id = get().activeSessionId;
    if (!id || pendingTranscriptActions.has(id)) return fallback;
    pendingTranscriptActions.add(id);
    try { return await action(); } finally { pendingTranscriptActions.delete(id); }
  };

  async function refreshActionPage(sessionId: string): Promise<void> {
    const detail = await api.getSession(sessionId, {
      conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE,
      contentLimit: 64 * 1024,
      toolContentLimit: 4096,
    });
    if (!detail.session) return;
    const page = detail.session.messages;
    const history = {
      messageStart: detail.session.messageStart ?? 0,
      hasMoreBefore: Boolean(detail.session.hasMoreBefore),
      contentLimited: true,
    };
    runtime.cacheSessionTranscript(sessionId, page, history);
    set((current) => ({
      ...invalidateTranscriptReading(current, sessionId),
      ...(current.activeSessionId === sessionId ? {
        messages: page,
        sessionHistory: { ...current.sessionHistory, [sessionId]: history },
      } : {}),
    }));
  }

  return {
    compactContext: async () => {
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId) return;
      if (state.isRunning || state.runningSessions[sessionId] ||
          state.manualCompactions?.[sessionId] !== undefined) {
        state.showToast(i18n.t("errors.AGENT_BUSY"), { variant: "info" });
        return;
      }
      const request = { requestId: ++manualRequestId, requestedAt: Date.now() };
      let failed = false;
      set((current) => ({
        isRunning: true,
        runningSessions: { ...current.runningSessions, [sessionId]: true },
        manualCompactions: { ...current.manualCompactions, [sessionId]: request },
      }));
      try {
        await api.compact({ sessionId });
      } catch (error) {
        // A matching terminal event already reported the failure, or newer work
        // owns this session. The old transport reply cannot pause that work.
        if (get().manualCompactions?.[sessionId]?.requestId !== request.requestId) return;
        failed = true;
        const code = (error as { code?: string })?.code;
        if (code === "CONTEXT_COMPACTION_FAILED") {
          set((current) => ({
            queuePaused: { ...current.queuePaused, [sessionId]: "context-compaction-failed" as const },
          }));
        }
        get().showToast(
          error instanceof Error ? error.message : i18n.t("contextCompaction.failed"),
          { variant: "error" },
        );
      } finally {
        set((current) => {
          const owner = current.manualCompactions?.[sessionId];
          if (owner?.requestId !== request.requestId) return {};
          recordSettledManualCompaction(runtime, sessionId, Math.max(request.requestedAt, Date.now()));
          return {
            ...releaseManualCompaction(current, sessionId, failed ? "failed" : "interrupted"),
            isRunning: current.activeSessionId === sessionId ? false : current.isRunning,
            runningSessions: { ...current.runningSessions, [sessionId]: false },
          };
        });
      }
    },

    retryAssistantMessage: async (messageId) => {
      let state = get();
      if (!state.activeSessionId || state.isRunning) return;
      // Provider errors are synthesized in the renderer and can be replaced
      // by a refreshed transcript after reconnect. In that case the error
      // row's temporary id is no longer present even though the failed turn
      // is still the visible tail. Fall back to the last user boundary while
      // retaining the exact assistant-message lookup when it is available.
      let index = state.messages.findIndex((message) => message.id === messageId);
      if (index < 0) index = state.messages.length;
      const target = state.messages[index];
      if (target && target.role !== "assistant") return;
      let userIndex = -1;
      for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i];
        if (
          candidate.role === "user" &&
          (candidate.content.trim() || candidate.attachments?.length)
        ) {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;
      const root = state.messages[userIndex];
      const prepared = await prepareTranscriptAction({ get, set }, runtime, root.id);
      state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return;
      await get().editUserMessage(root.id, root.content, root.attachments);
    },

    editUserMessage: async (messageId, content, attachments) => withTranscriptAction(async () => {
      const prepared = await prepareTranscriptAction({ get, set }, runtime, messageId);
      const state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return false;
      const sessionId = state.activeSessionId;
      if (!sessionId) return false;
      if (state.pendingPlans[sessionId]?.status === "pending") return false;
      const prompt = content.trim();
      const userIndex = state.messages.findIndex(
        (message) => message.id === messageId,
      );
      if (userIndex < 0 || state.messages[userIndex].role !== "user") return false;
      if (
        !prompt &&
        !(attachments ?? state.messages[userIndex].attachments)?.length
      ) {
        return false;
      }
      const promptAttachments = promptAttachmentsFromMessage(
        attachments ?? state.messages[userIndex].attachments,
      );
      const kept = state.messages.slice(0, userIndex);
      const truncateFromMessageId = state.messages[userIndex].id;
      const optimisticMessage = optimisticUserMessage(
        crypto.randomUUID(),
        prompt,
        (attachments ?? state.messages[userIndex].attachments ?? []).map(
          (attachment) => ({
            path: attachment.ref,
            name: attachment.name,
            kind: attachment.kind,
            mimeType: attachment.mimeType,
          }),
        ),
      );

      set((current) => ({
        ...invalidateTranscriptReading(current, sessionId),
        messages: [...kept, optimisticMessage],
        isRunning: true,
        error: null,
        errorCode: null,
        errorRetriable: null,
        runningSessions: { ...current.runningSessions, [sessionId]: true },
        latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
        sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
      }));

      try {
        await api.prompt({
          sessionId,
          content: prompt,
          messageId: optimisticMessage.id,
          viewingSessionId: viewingSessionIdForPrompt(get(), sessionId),
          attachments: promptAttachments,
          truncateFromMessageId,
        });
        return true;
      } catch (error) {
        runtime.forgetOptimisticUserMessage(sessionId, optimisticMessage.id);
        // Truncation may already have succeeded. Never resurrect the old ids.
        try { await refreshActionPage(sessionId); } catch { /* keep the bounded page */ }
        set((current) => ({
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          latestTurnResults: {
            ...current.latestTurnResults,
            [sessionId]: {
              status: "failed",
              turnId: `${sessionId}:${Date.now()}`,
              finishedAt: Date.now(),
              errorCode: (error as { code?: string })?.code,
            },
          },
          sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
          ...(current.activeSessionId === sessionId ? {
            isRunning: false,
            error: error instanceof Error ? error.message : String(error),
            errorCode: (error as { code?: string })?.code ?? null,
            errorRetriable: false,
          } : {}),
        }));
        return false;
      }
    }, false),

    clearError: () => set({ error: null, errorCode: null, errorRetriable: null }),

    activateMessageRevision: async (rootUserId, revisionIndex) => {
      let state = get();
      if (state.isRunning) return;
      const sessionId = state.activeSessionId;
      if (!sessionId) return;
      if (state.sessionHistory[sessionId]?.hasMoreBefore) {
        const fullMessages = await runtime.loadFullSessionMessages(sessionId);
        if (!fullMessages || get().activeSessionId !== sessionId) return;
        set((current) =>
          current.activeSessionId === sessionId
            ? {
                messages: fullMessages,
                sessionHistory: {
                  ...current.sessionHistory,
                  [sessionId]: { messageStart: 0, hasMoreBefore: false },
                },
              }
            : {},
        );
        state = get();
      }
      const rootIndex = state.messages.findIndex((message) => message.id === rootUserId);
      if (rootIndex < 0) return;
      const root = state.messages[rootIndex];
      const revisionFamilyId = root.revisionRootId || root.id;
      const prefix = state.messages.slice(0, rootIndex);
      try {
        const result = await api.activateSessionRevision({
          sessionId,
          rootUserId: revisionFamilyId,
          revisionIndex,
          prefix,
        });
        const messages = result.messages ?? prefix;
        const history = { messageStart: 0, hasMoreBefore: false };
        set((current) => ({
          ...invalidateTranscriptReading(current, sessionId),
          sessionHistory: { ...current.sessionHistory, [sessionId]: history },
          ...(current.retainedSessionIds.includes(sessionId) ? {
            retainedTranscripts: { ...current.retainedTranscripts, [sessionId]: messages },
          } : {}),
          ...(current.activeSessionId === sessionId ? {
            messages,
            error: null,
            errorCode: null,
          } : {}),
        }));
        runtime.cacheSessionTranscript(sessionId, messages, history);
      } catch (error) {
        set((current) => current.activeSessionId === sessionId ? {
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        } : {});
      }
    },

    withdrawAssistantRound: async (messageId) => {
      const initial = get();
      const sessionId = initial.activeSessionId;
      if (!sessionId || initial.isRunning || initial.runningSessions[sessionId]
        || initial.composerPrefill || initial.pendingPlans[sessionId]?.status === "pending"
        || initial.queuedPrompts[sessionId]?.length) throw new Error("请等待当前回复和排队消息结束后再撤回。");
      set({ isRunning: true });
      try {
        const full = await runtime.loadFullSessionMessages(sessionId);
        if (!full || get().activeSessionId !== sessionId) throw new Error("会话已切换，请重试。");
        const index = full.findLastIndex(m => m.role === "user");
        const target = full[index];
        if (index < 0 || target.id !== messageId || target.attachments?.length
          || full.slice(index).some(m => m.sessionMessage)) {
          throw new Error("仅可撤回最近一轮纯文本问答，包含附件或协作回执的轮次暂不支持。");
        }
        const kept = full.slice(0, index);
        await api.replaceSessionMessages(sessionId, kept, messageId);
        const history = { messageStart: 0, hasMoreBefore: false };
        runtime.cacheSessionTranscript(sessionId, kept, history);
        set(current => ({
          ...invalidateTranscriptReading(current, sessionId),
          ...(current.activeSessionId === sessionId ? { messages: kept,
            composerPrefill: { sessionId, onlyWhenEmpty: true, text: target.command || target.content, fileReferences: [] } } : {}),
          sessionHistory: { ...current.sessionHistory, [sessionId]: history },
          latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
          sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
          error: null, errorCode: null,
        }));
      } finally {
        set(current => current.activeSessionId === sessionId ? { isRunning: !!current.runningSessions[sessionId] } : {});
      }
    },

    deleteMessage: async (messageId) => withTranscriptAction(async () => {
      const initial = get();
      const sessionId = initial.activeSessionId;
      if (!sessionId || initial.isRunning || initial.runningSessions[sessionId]) return;
      if (!initial.messages.some((message) => message.id === messageId)) return;
      try {
        // Resolve the deletion against durable history under the host lock.
        // Never pull image-bearing history through the renderer/control pipe.
        const deletesLatestUser = initial.messages.findLast(message => message.role === "user")?.id === messageId;
        await api.deleteSessionMessage(sessionId, messageId);
        // Retire the deleted turn before publishing the previous transcript tail.
        // A newer turn may already own the session while the host call resolves.
        set((current) => {
          const reading = invalidateTranscriptReading(current, sessionId);
          if (!deletesLatestUser || current.runningSessions[sessionId] ||
              current.latestTurnResults[sessionId] !== initial.latestTurnResults[sessionId]) return reading;
          return {
            ...reading,
            latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
            sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
          };
        });
        await refreshActionPage(sessionId);
        set((current) => current.activeSessionId === sessionId
          ? { error: null, errorCode: null, errorRetriable: false } : {});
      } catch (error) {
        try { await refreshActionPage(sessionId); } catch { /* preserve the visible page */ }
        set((current) => current.activeSessionId === sessionId ? {
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
          errorRetriable: false,
        } : {});
      }
    }, undefined),

    rollbackWorkspaceChange: async (messageId, snapshotId) => {
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || state.isRunning) return null;
      try {
        const result = await api.workspaceReviewRollback({ sessionId, snapshotId });
        if (result.status === "rolledBack" || result.status === "alreadyRolledBack") {
          set((current) =>
            current.activeSessionId === sessionId
              ? {
                  messages: current.messages.map((message) =>
                    message.id === messageId
                      ? withReviewChangeState(message, "rolledBack")
                      : message,
                  ),
                }
              : {},
          );
        } else if (result.status === "conflict") {
          get().showToast(i18n.t("panel.review.rollbackConflict"), {
            variant: "warning",
          });
        } else if (result.status === "unavailable") {
          get().showToast(i18n.t("panel.review.rollbackUnavailable"), {
            variant: "warning",
          });
        }
        return result;
      } catch (error) {
        get().showToast(i18n.t("panel.review.rollbackError"), {
          variant: "error",
        });
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
        return null;
      }
    },

    abort: async () => {
      const stateBeforeAbort = get();
      const sessionId = stateBeforeAbort.activeSessionId;
      if (!sessionId) return;
      const stoppedTurnId = stateBeforeAbort.agentStatuses[sessionId]?.currentTurnId;
      const submittedDraft = runtime.submittedComposerDrafts.get(sessionId);
      const native = stateBeforeAbort.sessions.find((session) => session.id === sessionId)?.source === "pi-native";
      // Capture identity before awaiting abort; never undo a newer user's prompt.
      const stoppedUserId = stateBeforeAbort.messages
        .slice(submittedDraft?.messageCountBeforeSend ?? 0)
        .findLast((message) => message.role === "user")?.id;
      const preserveSteering = stateBeforeAbort.messages
        .slice(submittedDraft?.messageCountBeforeSend ?? 0)
        .findLast((message) => message.role === "user")?.steering;
      if (submittedDraft && !submittedDraft.abortResolution) {
        submittedDraft.abortResolution = new Promise<boolean>((resolve) => {
          submittedDraft.resolveAbort = resolve;
        });
      }
      const pendingForSession = sessionPermissions(stateBeforeAbort.pendingPermissions, sessionId);
      const rootPending = pendingForSession.filter((permission) => !permission.parentToolCallId);
      const [abortResult] = await Promise.allSettled([
        api.abort(sessionId),
        ...rootPending.map((permission) => api.resolvePermission({ requestId: permission.requestId, decision: "deny" })),
      ]);
      if (abortResult.status === "rejected") {
        submittedDraft?.resolveAbort?.(false);
        if (submittedDraft) {
          submittedDraft.abortResolution = undefined;
          submittedDraft.resolveAbort = undefined;
        }
        get().showToast(abortResult.reason instanceof Error ? abortResult.reason.message : String(abortResult.reason), { variant: "error" });
        return;
      }
      const isOriginalTurn = () => {
        const current = get().agentStatuses[sessionId]?.currentTurnId;
        return !current || current === stoppedTurnId;
      };
      if (!isOriginalTurn()) {
        submittedDraft?.resolveAbort?.(false);
        return; // A newer queued turn already owns this session.
      }
      get().getWriteProgress?.().clear(sessionId);
      const stoppedAtMs = Date.now();
      // A streaming Task with a real delegation id already runs in the
      // background and must stay live. Its child rows and approvals belong to
      // that delegate, not to the parent turn the user stopped.
      const admittedTaskIds = (rows: UiMessage[]) => {
        const admitted = new Set<string>();
        let changed = true;
        while (changed) {
          changed = false;
          for (const row of rows) {
            if (row.role !== "tool" || row.toolName !== "Task" || row.status !== "streaming") continue;
            const callId = row.toolCallId ?? row.id;
            if (!callId || admitted.has(callId)) continue;
            if (row.parentToolCallId && !admitted.has(row.parentToolCallId)) continue;
            const payload = toolResultPayload(row);
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
            const details = payload as { delegationId?: unknown; status?: unknown };
            if (typeof details.delegationId !== "string" || !details.delegationId || details.status !== "running") continue;
            admitted.add(callId);
            changed = true;
          }
        }
        return admitted;
      };
      const stoppedRows = (rows: UiMessage[]) => {
        const admitted = admittedTaskIds(rows);
        return rows.map((message) => {
          const callId = message.toolCallId ?? message.id;
          if (message.role === "tool" && callId && admitted.has(callId)) return message;
          if (message.parentToolCallId && admitted.has(message.parentToolCallId)) return message;
          if (message.role === "assistant" && message.status === "streaming") {
            return { ...settleStoppedAssistantMetrics(message, stoppedAtMs), status: "aborted" as const };
          }
          if (message.role === "tool" && message.status === "streaming") {
            return { ...message, status: "error" as const, content: message.content ?? "", toolCompletedAt: message.toolCompletedAt ?? new Date(stoppedAtMs).toISOString() };
          }
          return message;
        });
      };
      // Settle all UI projections together. A coarse running flag alone leaves
      // currentTurnId/activity and the transcript reconnect latch alive.
      set((current) => {
        const status = current.agentStatuses[sessionId];
        const existing = current.latestTurnResults[sessionId];
        const turnId = stoppedTurnId ?? existing?.turnId ?? `aborted:${sessionId}:${stoppedAtMs}`;
        const view = current.transcriptViews[sessionId];
        const retained = current.retainedTranscripts[sessionId];
        return {
          isRunning: current.activeSessionId === sessionId ? false : current.isRunning,
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          agentStatuses: status ? { ...current.agentStatuses, [sessionId]: { ...status, isRunning: false, currentTurnId: undefined, turnStartedAt: undefined, activity: undefined } } : current.agentStatuses,
          latestTurnResults: { ...current.latestTurnResults, [sessionId]: { status: "completed" as const, turnId, finishedAt: stoppedAtMs, errorCode: "TURN_ABORTED" } },
          messages: current.activeSessionId === sessionId ? stoppedRows(current.messages) : current.messages,
          retainedTranscripts: retained ? { ...current.retainedTranscripts, [sessionId]: stoppedRows(retained) } : current.retainedTranscripts,
          transcriptViews: view ? { ...current.transcriptViews, [sessionId]: { ...view, messages: stoppedRows(view.messages) } } : current.transcriptViews,
          pendingPermissions: clearRootPermissions(current.pendingPermissions, sessionId),
        };
      });
      const state = get();
      const visible = state.activeSessionId === sessionId ? state.messages : state.retainedTranscripts[sessionId];
      // A stopped turn leaves every historical row in `messages`. Caching that whole
      // array under a one-page window made the next reselect paint the full history:
      // `selectSession` reuses this snapshot verbatim and the pager then believes the
      // window is closed. Clamp the snapshot to the page the window describes.
      const cachedRows = visible
        ? boundTranscriptToConversationPage(visible)
        : undefined;
      if (cachedRows) {
        runtime.cacheSessionTranscript(
          sessionId,
          cachedRows,
          state.sessionHistory[sessionId],
        );
      }
      if (native) {
        // Native Pi is source-owned: refresh, never rewrite its messages.
        try {
          const detail = await api.getSession(sessionId, {
            conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE, contentLimit: 64 * 1024,
            toolContentLimit: 4096,
          });
          if (detail.session && isOriginalTurn()) {
            const rows = stoppedRows(detail.session.messages ?? []);
            const window = { messageStart: detail.session.messageStart ?? 0,
              hasMoreBefore: detail.session.hasMoreBefore === true, contentLimited: true };
            runtime.cacheSessionTranscript(sessionId, rows, window);
            set((current) => ({
              ...(current.activeSessionId === sessionId ? { messages: rows } : {}),
              retainedTranscripts: current.retainedTranscripts[sessionId]
                ? { ...current.retainedTranscripts, [sessionId]: rows } : current.retainedTranscripts,
              sessionHistory: { ...current.sessionHistory, [sessionId]: window },
            }));
          }
        } catch { /* The confirmed stop remains authoritative when refresh fails. */ }
      }
      if (native || state.activeSessionId !== sessionId || preserveSteering) {
        submittedDraft?.resolveAbort?.(false);
        runtime.submittedComposerDrafts.delete(sessionId);
        void flushPendingSessionConfiguration(sessionId);
        return;
      }
      const smartStop = resolveComposerSmartStop(state.messages, submittedDraft);
      if (smartStop.kind === "restore") {
        // Only an undo needs a full durable read. Never hydrate that full read
        // into the bounded UI window (and never truncate unseen history).
        const fullMessages = await runtime.loadFullSessionMessages(sessionId, false).catch(() => null);
        if (!fullMessages && get().activeSessionId === sessionId && isOriginalTurn()) {
          // Offline undo is local only: never rewrite an unseen durable history.
          const local = resolveComposerSmartStop(get().messages, submittedDraft);
          const localTail = local.kind === "restore" ? get().messages.slice(local.kept.length) : [];
          if (local.kind === "restore" && (!localTail.length || localTail[0].id === stoppedUserId)
              && !localTail.some(message => message.steering || message.sessionMessage)) {
            runtime.cacheSessionTranscript(sessionId, local.kept, get().sessionHistory[sessionId]);
            set(current => ({
              ...invalidateTranscriptReading(current, sessionId),
              messages: local.kept,
              composerPrefill: { ...local.draft, sessionId },
              retainedTranscripts: current.retainedTranscripts[sessionId]
                ? { ...current.retainedTranscripts, [sessionId]: local.kept } : current.retainedTranscripts,
            }));
            submittedDraft?.resolveAbort?.(true);
            runtime.submittedComposerDrafts.delete(sessionId);
            void flushPendingSessionConfiguration(sessionId);
            return;
          }
        }
        if (!fullMessages || get().activeSessionId !== sessionId || !isOriginalTurn()) {
          submittedDraft?.resolveAbort?.(false);
          runtime.submittedComposerDrafts.delete(sessionId);
          return;
        }
        const current = get();
        const merged = mergeLiveSessionMessages(fullMessages, current.messages);
        const submittedUser = current.messages.slice(submittedDraft?.messageCountBeforeSend ?? 0)
          .findLast((message) => message.role === "user" && !message.steering);
        const fullUserIndex = submittedUser ? merged.findIndex((message) => message.id === submittedUser.id) : -1;
        const fullStop = resolveComposerSmartStop(merged, submittedDraft && fullUserIndex >= 0
          ? { ...submittedDraft, messageCountBeforeSend: fullUserIndex }
          : submittedDraft);
        if (fullStop.kind === "restore") {
          try {
            if (fullStop.kept.length < merged.length) {
              const tail = merged.slice(fullStop.kept.length);
              if (!stoppedUserId || tail[0]?.id !== stoppedUserId) {
                throw new Error("Smart-stop target changed; transcript was not changed");
              }
              await api.replaceSessionMessages(sessionId, [], undefined, {
                targetUserId: stoppedUserId,
                expectedTailIds: tail.map((message) => message.id),
              });
            }
          } catch (error) {
            submittedDraft?.resolveAbort?.(false);
            runtime.submittedComposerDrafts.delete(sessionId);
            get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
            return;
          }
          const removedIds = new Set(merged.slice(fullStop.kept.length).map((message) => message.id));
          if (get().activeSessionId !== sessionId || !isOriginalTurn()) {
            // Apply the confirmed cut to its owner without replacing another
            // pane or messages produced by a newer turn while the RPC awaited.
            const current = get();
            const source = current.activeSessionId === sessionId
              ? current.messages
              : current.retainedTranscripts[sessionId] ?? runtime.sessionTranscriptCache.get(sessionId);
            const kept = source?.filter((message) => !removedIds.has(message.id));
            set((latest) => ({
              ...invalidateTranscriptReading(latest, sessionId),
              ...(kept && latest.activeSessionId === sessionId ? { messages: kept } : {}),
              ...(kept && latest.retainedSessionIds.includes(sessionId) ? {
                retainedTranscripts: { ...latest.retainedTranscripts, [sessionId]: kept },
              } : {}),
            }));
            if (kept) runtime.cacheSessionTranscript(sessionId, kept, current.sessionHistory[sessionId]);
            submittedDraft?.resolveAbort?.(false);
            return;
          }
          const kept = get().messages.filter((message) => !removedIds.has(message.id));
          const window = get().sessionHistory[sessionId];
          runtime.cacheSessionTranscript(sessionId, kept, window);
          runtime.submittedComposerDrafts.delete(sessionId);
          submittedDraft?.resolveAbort?.(true);
          set((current) => {
            return {
              ...invalidateTranscriptReading(current, sessionId),
              messages: kept,
              retainedTranscripts: current.retainedTranscripts[sessionId] ? { ...current.retainedTranscripts, [sessionId]: kept } : current.retainedTranscripts,
              composerPrefill: { ...fullStop.draft, sessionId },
            };
          });
          void flushPendingSessionConfiguration(sessionId);
          return;
        }
        // The durable read may contain a response absent from the live window.
        // Keep only its current window before settling, not the whole history.
        const firstId = get().messages[0]?.id;
        const start = firstId ? merged.findIndex((message) => message.id === firstId) : -1;
        if (start >= 0) {
          const rows = stoppedRows(merged.slice(start));
          runtime.cacheSessionTranscript(sessionId, rows, get().sessionHistory[sessionId]);
          set({ messages: rows });
        }
      }
      submittedDraft?.resolveAbort?.(false);
      runtime.submittedComposerDrafts.delete(sessionId);
      void flushPendingSessionConfiguration(sessionId);
    },

  };
}

/** Publish with the authoritative rewrite, not a later idle/running heuristic.
 * Releasing the view also retires its target identity and pending page token.
 * Earlier history can be read again from the canonical physical before cursor.
 */
function invalidateTranscriptReading(
  state: AppState,
  sessionId: string,
): Partial<AppState> {
  return {
    transcriptViews: withoutRecordKey(state.transcriptViews, sessionId),
    ...(state.subagentPanel?.sessionId === sessionId && state.subagentPanel.searchRequestId
      ? { subagentPanel: null }
      : {}),
  };
}

function withoutRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
