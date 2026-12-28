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

  async function refreshActionPage(sessionId: string, stillCurrent = () => true): Promise<void> {
    const detail = await api.getSession(sessionId, {
      conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE,
      contentLimit: 64 * 1024,
      toolContentLimit: 4096,
    });
    if (!stillCurrent() || !detail.session) return;
    const page = detail.session.messages;
    const history = {
      messageStart: detail.session.messageStart ?? 0,
      hasMoreBefore: Boolean(detail.session.hasMoreBefore),
      contentLimited: true,
    };
    runtime.cacheSessionTranscript(sessionId, page, history);
    set((current) => ({
      ...invalidateTranscriptReading(current, sessionId),
      sessionHistory: { ...current.sessionHistory, [sessionId]: history },
      ...(current.retainedSessionIds.includes(sessionId) ? {
        retainedTranscripts: { ...current.retainedTranscripts, [sessionId]: page },
      } : {}),
      ...(current.activeSessionId === sessionId ? { messages: page } : {}),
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

    activateMessageRevision: async (rootUserId, revisionIndex) => withTranscriptAction(async () => {
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || state.isRunning || state.runningSessions[sessionId]) return;
      const root = state.messages.find(message => message.id === rootUserId)
        ?? state.transcriptViews[sessionId]?.messages.find(message => message.id === rootUserId);
      if (!root || root.role !== "user") return;
      const ownsTurn = () => !get().runningSessions[sessionId] &&
        get().latestTurnResults[sessionId] === state.latestTurnResults[sessionId];
      try {
        await api.activateSessionRevisionById({
          sessionId,
          rootUserId: root.revisionRootId || root.id,
          expectedRootMessageId: root.id,
          revisionIndex,
        });
        set(current => invalidateTranscriptReading(current, sessionId));
        if (!ownsTurn()) return;
        const currentRead = runtime.invalidateSessionTranscript(sessionId);
        await refreshActionPage(sessionId, () => currentRead() && ownsTurn());
        if (currentRead() && ownsTurn() && get().activeSessionId === sessionId) {
          set({ error: null, errorCode: null });
        }
      } catch (error) {
        set((current) => current.activeSessionId === sessionId && ownsTurn() ? {
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        } : {});
      }
    }, undefined),

    withdrawAssistantRound: async (messageId) => {
      const initial = get();
      const sessionId = initial.activeSessionId;
      const blocked = (state: AppState, id: string) => state.runningSessions[id] || state.composerPrefill
        || state.pendingPlans[id]?.status === "pending" || state.queuedPrompts[id]?.length;
      if (!sessionId || !messageId.trim() || initial.isRunning || pendingTranscriptActions.has(sessionId)
        || blocked(initial, sessionId)) throw new Error("请等待当前回复和排队消息结束后再撤回。");
      pendingTranscriptActions.add(sessionId);
      set({ isRunning: true });
      try {
        // Only the canonical question is needed to refill the composer. Never
        // restore a clipped display preview or send the visible prefix back.
        const { message: target } = await api.getSessionMessage(sessionId, messageId);
        const state = get();
        if (state.activeSessionId !== sessionId || blocked(state, sessionId)
          || state.messages.at(-1)?.id !== initial.messages.at(-1)?.id) throw new Error("会话已切换，请重试。");
        const index = state.messages.findLastIndex(m => m.role === "user");
        if (state.messages[index]?.id !== messageId || state.messages[index].attachments?.length
          || target?.id !== messageId || target.role !== "user" || target.displayTruncated
          || target.attachments?.length || target.sessionMessage || state.messages.slice(index).some(m => m.sessionMessage)) {
          throw new Error("仅可撤回最近一轮纯文本问答，包含附件或协作回执的轮次暂不支持。");
        }
        await api.replaceSessionMessages(sessionId, [], messageId);
        if (get().runningSessions[sessionId] || get().latestTurnResults[sessionId] !== state.latestTurnResults[sessionId]) {
          set(current => invalidateTranscriptReading(current, sessionId));
          return;
        }
        const currentRead = runtime.invalidateSessionTranscript(sessionId);
        // Publish the confirmed cut and draft even if the page reload fails.
        const kept = state.messages.slice(0, index);
        runtime.cacheSessionTranscript(sessionId, kept, state.sessionHistory[sessionId]);
        set(current => ({
          ...invalidateTranscriptReading(current, sessionId),
          ...(current.retainedSessionIds.includes(sessionId) ? {
            retainedTranscripts: { ...current.retainedTranscripts, [sessionId]: kept },
          } : {}),
          ...(current.activeSessionId === sessionId ? {
            messages: kept, error: null, errorCode: null,
            ...(!current.composerPrefill ? {
              composerPrefill: { sessionId, onlyWhenEmpty: true, text: target.command || target.content, fileReferences: [] },
            } : {}),
          } : {}),
          latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
          sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
        }));
        await refreshActionPage(sessionId, () => currentRead() && !get().runningSessions[sessionId]
          && !get().latestTurnResults[sessionId]);
      } finally {
        pendingTranscriptActions.delete(sessionId);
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
        const draft = runtime.submittedComposerDrafts.get(sessionId);
        return (!current || current === stoppedTurnId) && (!draft || draft === submittedDraft);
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
      const finishStop = (restored: boolean) => {
        submittedDraft?.resolveAbort?.(restored);
        if (runtime.submittedComposerDrafts.get(sessionId) === submittedDraft) {
          runtime.submittedComposerDrafts.delete(sessionId);
        }
        void flushPendingSessionConfiguration(sessionId);
      };
      if (native || state.activeSessionId !== sessionId || preserveSteering) return finishStop(false);
      const smartStop = resolveComposerSmartStop(state.messages, submittedDraft);
      if (smartStop.kind !== "restore") return finishStop(false);

      const ownsStop = () => get().activeSessionId === sessionId && isOriginalTurn()
        && !get().runningSessions[sessionId] && get().latestTurnResults[sessionId] === state.latestTurnResults[sessionId];
      const durable = await readSmartStopTail(sessionId, stoppedUserId, ownsStop);
      if (!ownsStop()) return finishStop(false);
      const local = resolveComposerSmartStop(get().messages, submittedDraft);
      if (local.kind !== "restore") return finishStop(false);
      const tail = get().messages.slice(local.kept.length);
      if (tail[0]?.id !== stoppedUserId || tail.some(message => message.steering || message.sessionMessage)) {
        return finishStop(false);
      }
      let draft = local.draft;
      let removed = tail;
      if (durable && stoppedUserId) {
        const index = durable.findIndex(message => message.id === stoppedUserId);
        if (index < 0 || durable[index].role !== "user") return finishStop(false);
        const suffix = durable.slice(index);
        if (suffix.some(message => message.steering || message.sessionMessage)) return finishStop(false);
        removed = mergeLiveSessionMessages(suffix, tail);
        if (removed[0]?.id !== stoppedUserId || !removed.slice(1).every(isEmptyReply)) {
          // Late durable output wins over the unanswered live projection.
          const rows = stoppedRows([...local.kept, ...removed]);
          runtime.cacheSessionTranscript(sessionId, rows, get().sessionHistory[sessionId]);
          set({ messages: rows });
          return finishStop(false);
        }
        try {
          if (!submittedDraft) {
            // A reload lost the structured snapshot. Rehydrate just the user
            // row if the bounded safety probe shortened its original text.
            const beforeRead = get().messages;
            const target = suffix[0].displayTruncated
              ? (await api.getSessionMessage(sessionId, stoppedUserId)).message : suffix[0];
            if (!ownsStop() || get().messages !== beforeRead || !target || target.id !== stoppedUserId || target.role !== "user"
              || target.displayTruncated || target.steering || target.sessionMessage) return finishStop(false);
            draft = { text: target.content, fileReferences: [] };
          }
          await api.replaceSessionMessages(sessionId, [], undefined, {
            targetUserId: stoppedUserId,
            expectedTailIds: removed.map(message => message.id),
          });
        } catch (error) {
          get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
          return finishStop(false);
        }
      } else if (!submittedDraft && tail[0]?.displayTruncated) {
        return finishStop(false);
      }
      // With no durable read this is an offline, local-only undo. After an
      // acknowledged cut, remove only its identities even if a new turn won.
      const restore = ownsStop();
      const current = get();
      const source = current.activeSessionId === sessionId
        ? current.messages : current.retainedTranscripts[sessionId] ?? runtime.sessionTranscriptCache.get(sessionId);
      const removedIds = new Set(removed.map(message => message.id));
      const kept = source?.filter(message => !removedIds.has(message.id));
      if (durable && stoppedUserId && restore) runtime.invalidateSessionTranscript(sessionId);
      set((latest) => ({
        ...invalidateTranscriptReading(latest, sessionId),
        ...(kept && latest.activeSessionId === sessionId ? { messages: kept } : {}),
        ...(kept && latest.retainedTranscripts[sessionId] ? {
          retainedTranscripts: { ...latest.retainedTranscripts, [sessionId]: kept },
        } : {}),
        ...(restore ? { composerPrefill: { ...draft, sessionId } } : {}),
      }));
      if (kept) runtime.cacheSessionTranscript(sessionId, kept, current.sessionHistory[sessionId]);
      finishStop(restore);
    },

  };
}

function isEmptyReply(message: UiMessage): boolean {
  return message.role === "assistant" && !message.content.trim() && !message.thinking?.trim()
    && !message.displayTruncated && !message.steering && !message.sessionMessage;
}

/** Ordinary messageLimit pages expand to a turn boundary. Use strict pages
 * instead, walking back only across empty replies up to the host's ID limit.
 * An interrupted partial probe is not evidence for a local offline undo. */
async function readSmartStopTail(sessionId: string, targetId: string | undefined, current: () => boolean) {
  const tail: UiMessage[] = [];
  let before: number | undefined;
  while (tail.length < 1024 && current()) {
    const detail = await api.getSession(sessionId, {
      strictHistory: true, messageBefore: before, messageLimit: Math.min(200, 1024 - tail.length), contentLimit: 4096,
    }).catch(() => null);
    const page = detail?.session;
    if (!page) return tail.length ? [] : undefined;
    if (!page.messages.length || (page.id && page.id !== sessionId)) return [];
    tail.unshift(...page.messages);
    const start = page.messageStart ?? 0;
    if (!targetId || !page.messages.every(isEmptyReply) || !page.hasMoreBefore || start <= 0
      || (before !== undefined && start >= before)) break;
    before = start;
  }
  return tail;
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
