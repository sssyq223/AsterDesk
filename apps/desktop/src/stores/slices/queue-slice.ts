import { queuedTurnStartingMessage } from "../../lib/queued-turn-presentation";
import i18n from "i18next";
import type {
  AgentQueueChangedEvent,
  AgentPromptAttachment,
  AppError,
  SessionSummary,
  UiMessage,
  QueuedTurnSummary,
} from "@asterdesk/shared";
import { api } from "../../lib/api";
import { isRemoteProjectPath } from "../../lib/sidebar-session-groups";
import {
  enqueueQueuedPrompt,
  canReorderQueuedPrompt,
  isPendingQueuedPrompt,
  isQueueReceiptGuarded,
  isQueueMutationLocked,
  queuedPromptForSession,
  removeQueuedPrompt,
  reorderQueuedPrompt,
  type QueuedPrompt,
  type QueuedPromptDirection,
} from "../../lib/queued-prompts";
import type {
  ComposerDraftSnapshot,
  ComposerPrefill,
} from "../../lib/composer-smart-stop";
import { optimisticUserMessage } from "../../lib/session-transcript";
import type { AppState } from "../app-state";
import {
  type SessionRuntime,
  type SubmittedComposerDraft,
} from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

type PromptAttachmentConverter = (
  references: ComposerDraftSnapshot["fileReferences"],
) => AgentPromptAttachment[];

export type QueueSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  promptAttachmentsFromDraft: PromptAttachmentConverter;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  promptFallbackSessionTitle: (content: string, emptyTitle: string) => string;
  untitledTaskTitle: () => string;
  isDefaultSessionTitle: (title?: string | null) => boolean;
  triggerAutoTitleSummarization: (sessionId: string) => Promise<void>;
  viewingSessionIdForPrompt: (
    state: Pick<AppState, "page" | "activeSessionId">,
    sessionId: string,
  ) => string | null;
  messageErrorFromUnknown: (error: unknown) => AppError;
  assistantErrorMessage: (error: AppError) => UiMessage;
  materializeDraftSession: (intent?: number) => Promise<string | null>;
};

/** IPC can wrap RACP error.data in AppError.details (and nest details again). */
function queueFailure(error: unknown): {
  message: string;
  capacity: boolean;
  sessionPersistencePending: boolean;
  contextPause?: "context-too-large" | "context-compaction-failed";
} {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  let full = false;
  let sessionPersistencePending = false;
  let limit: number | undefined;
  let contextPause: "context-too-large" | "context-compaction-failed" | undefined;
  while (pending.length) {
    const value = pending.shift();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (!message && typeof record.message === "string") message = record.message;
    if (record.code === "CONTEXT_TOO_LARGE") contextPause = "context-too-large";
    if (record.sessionPersistencePending === true) sessionPersistencePending = true;
    if (record.code === "CONTEXT_COMPACTION_FAILED") contextPause = "context-compaction-failed";
    // AGENT_BUSY alone also means native/session/host contention, not capacity.
    if (record.queueFull === true || record.code === "QUEUE_FULL" || record.errorCode === "QUEUE_FULL") full = true;
    const candidate = record.maxQueuedTurnsPerSession;
    if (limit === undefined && typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0) limit = candidate;
    for (const key of ["details", "data", "error", "cause"]) pending.push(record[key]);
  }
  full ||= /\bQUEUE_FULL\b|\bsession queue is full\b/i.test(message);
  return {
    capacity: full,
    sessionPersistencePending,
    contextPause,
    message: full ? i18n.t("chat.queueFull", { limit: limit ?? 100 }) : message || String(error),
  };
}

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

function isLegacyContinuePrompt(entry: Pick<QueuedTurnSummary, "content" | "createdAt">): boolean {
  // These exact phrases came from the removed Continue button. They are
  // transport leftovers, not user-authored prompts, so never mirror or keep
  // them even when a recent queue record is restored after a quick restart.
  void entry.createdAt;
  return LEGACY_CONTINUE_PROMPTS.has(entry.content.trim().replace(/\s+/g, " "));
}

export function createQueueSlice({
  get,
  set,
  runtime,
  promptAttachmentsFromDraft,
  withoutRecordKey,
  promptFallbackSessionTitle,
  untitledTaskTitle,
  isDefaultSessionTitle,
  triggerAutoTitleSummarization,
  viewingSessionIdForPrompt,
  messageErrorFromUnknown,
  assistantErrorMessage,
  materializeDraftSession,
}: QueueSliceDependencies): Pick<
  AppState,
  | "enqueuePrompt"
  | "removeQueuedPrompt"
  | "moveQueuedPrompt"
  | "editQueuedPrompt"
  | "sendQueuedNow"
  | "refreshQueuedPrompts"
  | "applyQueueChanged"
  | "sendPrompt"
  | "steerPrompt"
> {
  function draftAttachmentsReady(draft?: ComposerDraftSnapshot): boolean {
    // Old/restored snapshots can bypass the composer wait. Reject the whole
    // submission before conversion, optimistic rows or durable admission.
    if (!draft?.fileReferences.some((reference) => /^pending:\/\//i.test(reference.path))) return true;
    get().showToast(i18n.t("chat.pasteInProgress"), { variant: "error" });
    return false;
  }
  const queuedDrafts = new Map<string, ComposerDraftSnapshot>();
  // Keep an edited row in its captured slot through admission and reorder ACKs.
  const restoringQueuePlacements = new Map<string, {
    sessionId: string; targetId: string; placement: "before" | "after";
  }>();
  function preserveEditedQueuePositions(sessionId: string, rows: QueuedPrompt[]): QueuedPrompt[] {
    let next = rows;
    for (const [messageId, slot] of restoringQueuePlacements) {
      if (slot.sessionId !== sessionId) continue;
      const index = next.findIndex((row) => row.userMessageId === messageId);
      if (index < 0 || !next.some((row) => row.id === slot.targetId)) continue;
      const row = next[index];
      const reordered = next.filter((_, i) => i !== index);
      const target = reordered.findIndex((item) => item.id === slot.targetId);
      if (target < 0) continue;
      reordered.splice(target + (slot.placement === "after" ? 1 : 0), 0, row);
      next = reordered;
    }
    return next;
  }
  const editedQueuePlacements = new Map<string, {
    targetId: string;
    placement: "before" | "after";
  }>();
  const pendingSubmissions = new Set<string>();
  const pendingQueueSubmissions = new Set<string>();
  const pendingImmediateSubmissions = new Set<string>();
  const startingQueueMessages = new Map<string, ReturnType<typeof optimisticUserMessage>>();
  const canceledPendingQueueIds = new Set<string>();
  const immediateRequests = new Set<string>();
  const immediateSessions = new Map<string, string>();
  // A send-now click can arrive before queuePrompt returns its durable ID.
  const pendingImmediateQueueIds = new Set<string>();
  // Suppress only the transient Ctrl+Enter transport mirror, never fallback
  // queues or uncertain/delivered receipts after the request settles.
  const inlineImmediateIds = new Set<string>();
  const queueRefreshes = new Map<string, symbol>();
  // Remove/edit acknowledgements can race a stale queue-changed event. Keep a
  // tombstone for the lifetime of this store (queue IDs are never reused), so
  // an edited prompt cannot reappear beside its replacement after a snapshot.
  const locallyRemovedQueueIds = new Set<string>();
  // Which admission each local `pending:` row stands for. The host echoes the
  // same `userMessageId`, so this lets a snapshot recognize its own row instead
  // of keeping both the mirror and the pending row for one frame - the duplicate
  // queue card seen while a reply is streaming and refreshes arrive rapidly.
  const pendingAdmissions = new Map<string, string>();
  // Track host evidence until the admission RPC settles, even after its local
  // pending card has been replaced. A late ACK must not resurrect a drained row.
  const admissionEvidence = new Map<string, {
    sessionId: string; observed: boolean; retired: boolean; entry?: QueuedTurnSummary;
  }>();
  const reorderRequests = new Set<string>();
  const removalRequests = new Set<string>();

  let editingQueue = false;

  async function sendNow(sessionId: string, promptId: string, expectedTurnId: string | null, initialMessage?: UiMessage): Promise<boolean> {
    if (immediateRequests.has(promptId) || removalRequests.has(promptId) || get().pendingPlans[sessionId]?.status === "pending") return false;
    if (get().sessions.find((session) => session.id === sessionId)?.source === "pi-native") {
      get().showToast(i18n.t("chat.nativeSessionBusy"), { variant: "info" });
      return false;
    }
    const item = queuedPromptForSession(get().queuedPrompts, sessionId, promptId);
    if (!item) return false;
    const message = initialMessage ?? optimisticUserMessage(item.sessionMessageId ?? item.userMessageId ?? promptId, item.content, item.draft.fileReferences);
    const running = get().runningSessions[sessionId] === true;
    // `null` tells the Host "there is definitely no turn to steer into", while
    // `undefined` asks it to resolve its own active turn. Reporting an unknown
    // turn id as `null` made the Host refuse to steer, so an immediate send
    // parked at the head of the queue and was never dispatched - exactly the
    // first queued message that Ctrl+Enter could not send.
    const targetTurnId = running ? (expectedTurnId ?? undefined) : null;
    message.steering = running;
    const transcript = get().activeSessionId === sessionId
      ? get().messages : runtime.sessionTranscriptCache.get(sessionId);
    const inserted = !transcript?.some((row) => row.id === message.id);
    // A retry must not overwrite a confirmed echo with a retractable row.
    if (inserted) runtime.insertOptimisticUserMessage(sessionId, message);
    immediateRequests.add(promptId);
    immediateSessions.set(promptId, sessionId);
    const mark = (sendingNow: boolean) => set((state) => {
      const queue = state.queuedPrompts[sessionId];
      if (!queue) return { queuedPrompts: state.queuedPrompts };
      return {
        queuedPrompts: {
          ...state.queuedPrompts,
          [sessionId]: queue.map((item) =>
            item.id === promptId ? { ...item, sendingNow } : item),
        },
      };
    });
    mark(true);
    try {
      const result = await api.prioritizeQueuedPrompt(promptId, targetTurnId);
      if (result.delivery === "queued") {
        // A queued receipt is not a new transcript turn. Retract only the
        // exact provisional object; a canonical echo may already have replaced it.
        if (inserted || initialMessage) runtime.retractOptimisticUserMessage(sessionId, message);
      } else if (result.delivery === "started") {
        const current = get().activeSessionId === sessionId
          ? get().messages : runtime.sessionTranscriptCache.get(sessionId);
        // Never overwrite a newer canonical echo with an old optimistic copy.
        if (current?.includes(message)) {
          runtime.insertOptimisticUserMessage(sessionId, { ...message, steering: false });
        }
      }
      const current = get().activeSessionId === sessionId
        ? get().messages : runtime.sessionTranscriptCache.get(sessionId);
      set((state) => ({ queuedPrompts: {
        ...state.queuedPrompts,
        [sessionId]: (state.queuedPrompts[sessionId] ?? []).map((row) => row.id === promptId
          ? {
              ...row,
              presentedInTranscript: Boolean(current?.some((item) => item.id === message.id)),
              queueStatus: result.delivery === "steered" ? "delivered" : row.priority !== undefined ? "promoted" : "queued",
            } : row),
      } }));
      if (result.delivery === "queued") {
        get().showToast(i18n.t("chat.steeringQueued"), { variant: "info" });
      } else if (result.delivery === "steered" && result.cleanupPending) {
        get().showToast(i18n.t("chat.steeringCleanupPending"), { variant: "error" });
      } else {
        set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
      }
      return result.delivery !== "queued";
    } catch (error) {
      // Failed IPC is not proof of refusal. Keep a retryable receipt guard even
      // if the queue refresh is offline; a Host event can confirm it is unsent.
      set((state) => ({ queuedPrompts: {
        ...state.queuedPrompts,
        [sessionId]: (state.queuedPrompts[sessionId] ?? []).map((row) => row.id === promptId
          ? { ...row, queueStatus: row.queueStatus === "delivered" ? "delivered" : "ambiguous" } : row),
      } }));
      if (inserted) runtime.retractOptimisticUserMessage(sessionId, message);
      get().showToast(queueFailure(error).message, { variant: "error" });
      return false;
    } finally {
      immediateRequests.delete(promptId);
      immediateSessions.delete(promptId);
      // Clear RPC feedback even if refresh fails; receipt guards are independent.
      mark(false);
      void get().refreshQueuedPrompts(sessionId);
    }
  }
  /** Reconcile an uncertain/accepted receipt before allowing a mutation. */
  async function reconcileQueuedReceipt(
    sessionId: string,
    promptId: string,
  ): Promise<"removed" | "queued" | "blocked"> {
    const item = queuedPromptForSession(get().queuedPrompts, sessionId, promptId);
    if (!item || !isQueueReceiptGuarded(item)) return item ? "queued" : "blocked";
    if (immediateRequests.has(promptId) || removalRequests.has(promptId)) return "blocked";
    immediateRequests.add(promptId);
    immediateSessions.set(promptId, sessionId);
    const mark = (sendingNow: boolean) => set((state) => {
      const queue = state.queuedPrompts[sessionId];
      if (!queue) return { queuedPrompts: state.queuedPrompts };
      return {
        queuedPrompts: {
          ...state.queuedPrompts,
          [sessionId]: queue.map((row) =>
            row.id === promptId ? { ...row, sendingNow } : row),
        },
      };
    });
    mark(true);
    try {
      const result = await api.prioritizeQueuedPrompt(
        promptId,
        // Same distinction as `sendNow`: an unknown turn id must stay
        // `undefined` so the Host resolves its own active turn instead of
        // being told there is nothing to steer into.
        get().runningSessions[sessionId] === true
          ? get().agentStatuses[sessionId]?.currentTurnId ?? undefined
          : null,
      );
      if (result.delivery === "steered" && !result.cleanupPending) {
        locallyRemovedQueueIds.add(promptId);
        set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
        queuedDrafts.delete(promptId);
        return "removed";
      }
      if (result.delivery === "started") {
        locallyRemovedQueueIds.add(promptId);
        set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
        queuedDrafts.delete(promptId);
        return "removed";
      }
      set((state) => ({ queuedPrompts: {
        ...state.queuedPrompts,
        [sessionId]: (state.queuedPrompts[sessionId] ?? []).map((row) => row.id === promptId
          ? {
              ...row,
              queueStatus: result.cleanupPending || result.delivery === "steered"
                ? "delivered"
                : row.priority !== undefined ? "promoted" : "queued",
            }
          : row),
      } }));
      if (result.cleanupPending) {
        get().showToast(i18n.t("chat.steeringCleanupPending"), { variant: "error" });
        return "blocked";
      }
      return "queued";
    } catch (error) {
      set((state) => ({ queuedPrompts: {
        ...state.queuedPrompts,
        [sessionId]: (state.queuedPrompts[sessionId] ?? []).map((row) => row.id === promptId
          ? { ...row, queueStatus: "ambiguous" } : row),
      } }));
      get().showToast(queueFailure(error).message, { variant: "error" });
      return "blocked";
    } finally {
      immediateRequests.delete(promptId);
      immediateSessions.delete(promptId);
      mark(false);
      void get().refreshQueuedPrompts(sessionId);
    }
  }

  function toQueuedPrompt(entry: QueuedTurnSummary): QueuedPrompt {
    const localRow = get().queuedPrompts[entry.sessionId]?.find((row) => row.id === entry.id);
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      content: entry.content,
      ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
      ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
      draft: queuedDrafts.get(entry.id) ?? localRow?.draft ?? {
        text: entry.content,
        fileReferences: (entry.attachments ?? []).map((attachment) => ({ ...attachment })),
      },
      createdAt: Date.parse(entry.createdAt) || Date.now(),
      ...(entry.priority === undefined ? {} : { priority: entry.priority }),
      queueStatus: entry.queueStatus ?? (entry.priority !== undefined ? "promoted" : "queued"),
      sendingNow: immediateRequests.has(entry.id),
      presentedInTranscript:
        inlineImmediateIds.has(entry.id) ||
        Boolean(entry.userMessageId && inlineImmediateIds.has(entry.userMessageId)) ||
        localRow?.presentedInTranscript === true,
    };
  }

  function applyQueueEntries(
    sessionId: string,
    entries: QueuedTurnSummary[],
  ): void {
    const visibleEntries = entries.filter((entry) =>
      !locallyRemovedQueueIds.has(entry.id) &&
      !(entry.userMessageId && locallyRemovedQueueIds.has(entry.userMessageId)));
    for (const [messageId, evidence] of admissionEvidence) {
      if (evidence.sessionId !== sessionId) continue;
      const entry = visibleEntries.find((row) => row.userMessageId === messageId);
      if (entry) {
        evidence.observed = true;
        evidence.entry = entry;
      } else if (evidence.observed) {
        evidence.retired = true;
        evidence.entry = undefined;
      }
    }
    const promotedIds = new Set(
      visibleEntries
        .filter((entry) => entry.queueStatus === "promoted" || entry.priority !== undefined)
        .map((entry) => entry.sessionMessageId ?? entry.userMessageId)
        .filter((id): id is string => Boolean(id)),
    );
    for (const entry of visibleEntries) {
      if (entry.queueStatus !== "promoted" && entry.priority === undefined) continue;
      const messageId = entry.sessionMessageId ?? entry.userMessageId;
      if (!messageId || inlineImmediateIds.has(messageId)) continue;
      const fileReferences = (entry.attachments ?? []).map((attachment) => ({ ...attachment }));
      runtime.insertOptimisticUserMessage?.(
        sessionId,
        optimisticUserMessage(messageId, entry.content, fileReferences, entry.createdAt),
      );
    }
    set((state) => {
      const current = state.queuedPrompts[sessionId] ?? [];
      const mirrored = visibleEntries.map((entry) => {
        const row = toQueuedPrompt(entry);
        const messageId = entry.sessionMessageId ?? entry.userMessageId;
        return messageId && promotedIds.has(messageId) ? { ...row, presentedInTranscript: true } : row;
      });
      // Queue-change can race the queuePrompt acknowledgement by one render:
      // the durable mirror is already in `entries` while the local pending
      // row is still present. Keep the pending row only when it represents a
      // genuinely different submission. Matching the stable user message id
      // prevents one-frame duplicate queue cards without coalescing two
      const mirroredMessageIds = new Set(
        mirrored.flatMap((row) =>
          [row.id, row.sessionMessageId, row.userMessageId].filter(
            (id): id is string => Boolean(id),
          ),
        ),
      );
      const pending = current.filter((item) => {
        if (!isPendingQueuedPrompt(item)) return false;
        const submitted = pendingAdmissions.get(item.id) ?? item.userMessageId;
        if (!submitted) return true;
        if (admissionEvidence.get(submitted)?.retired) return false;
        // A snapshot can name the durable row before it echoes the user message
        // id. The local admission map is then the only evidence that the mirror
        // row IS this submission, so claim it there too instead of leaving both
        // rows on screen for a frame.
        if (mirroredMessageIds.has(submitted)) return false;
        return !mirrored.some((row) => row.id === submitted);
      });
      // Once the mirror owns the submission, the local admission no longer has
      // to be remembered: keeping it would let a later, genuinely new prompt
      // reuse a stale id.
      const pendingIds = new Set(pending.map((item) => item.id));
      for (const id of pendingAdmissions.keys()) {
        if (!pendingIds.has(id)) pendingAdmissions.delete(id);
      }
      for (const item of current) {
        if (
          !isPendingQueuedPrompt(item) &&
          !visibleEntries.some((entry) => entry.id === item.id)
        ) {
          queuedDrafts.delete(item.id);
        }
      }
      const next = { ...state.queuedPrompts };
      const merged = preserveEditedQueuePositions(sessionId, [...mirrored, ...pending]);
      if (merged.length === 0) delete next[sessionId];
      else next[sessionId] = merged;
      return { queuedPrompts: next };
    });
  }

  /** Keep the row/draft until the Host confirms that it was actually retracted. */
  async function detachQueuedPrompt(
    sessionId: string,
    promptId: string,
    mode: "remove" | "edit" = "remove",
  ): Promise<boolean> {
    let item = queuedPromptForSession(get().queuedPrompts, sessionId, promptId);
    if (!item || removalRequests.has(promptId)) return false;
    if (isPendingQueuedPrompt(item)) {
      canceledPendingQueueIds.add(promptId);
      if (item.userMessageId) locallyRemovedQueueIds.add(item.userMessageId);
      locallyRemovedQueueIds.add(promptId);
      set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
      queuedDrafts.delete(promptId);
      return true;
    }
    if (isQueueReceiptGuarded(item)) {
      const outcome = await reconcileQueuedReceipt(sessionId, promptId);
      if (outcome === "removed") return mode === "remove";
      if (outcome === "blocked") return false;
      item = queuedPromptForSession(get().queuedPrompts, sessionId, promptId);
      if (!item) return mode === "remove";
    }
    if (isQueueMutationLocked(item)) return false;
    removalRequests.add(promptId);
    try {
      await api.removeQueuedPrompt(promptId);
      locallyRemovedQueueIds.add(promptId);
      set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
      queuedDrafts.delete(promptId);
      return true;
    } catch (error) {
      const message = queueFailure(error).message;
      if (/only (?:an? )?undelivered queued turn can be canceled|only a queued turn can be canceled|already running/i.test(message)) {
        // The renderer's queue mirror can race the Host drain: the row was
        // visible when clicked, but the Host has already started it. It is no
        // longer editable/removable, so reconcile locally without an error.
        locallyRemovedQueueIds.add(promptId);
        set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
        void get().refreshQueuedPrompts(sessionId);
        return false;
      }
      get().showToast(message, { variant: "error" });
      void get().refreshQueuedPrompts(sessionId);
      return false;
    } finally {
      removalRequests.delete(promptId);
    }
  }

  return {
    enqueuePrompt: async (content, draft, requestedSessionId, immediate = false) => {
      if (!draftAttachmentsReady(draft)) return false;
      const sessionId = requestedSessionId ?? get().activeSessionId;
      if (!sessionId) return false;
      const expectedTurnId = get().agentStatuses[sessionId]?.currentTurnId ?? null;
      const queuedDraft: ComposerDraftSnapshot = draft
        ? {
            text: draft.text,
            fileReferences: draft.fileReferences.map((reference) => ({
              ...reference,
            })),
          }
        : { text: content, fileReferences: [] };
      const attachments = promptAttachmentsFromDraft(queuedDraft.fileReferences);
      const editPlacement = editedQueuePlacements.get(sessionId);
      const optimistic = immediate ? optimisticUserMessage(crypto.randomUUID(), content, queuedDraft.fileReferences) : undefined;
      // Every queued prompt keeps one stable user-row identity from admission
      // through the later normal turn. This prevents the right-aligned user row
      // from being lost when the host echoes the started queue entry.
      const userMessageId = optimistic?.id ?? crypto.randomUUID();
      if (optimistic) {
        optimistic.steering = true;
        inlineImmediateIds.add(optimistic.id);
        runtime.insertOptimisticUserMessage(sessionId, optimistic);
      }
      const item: QueuedPrompt = {
        id: `pending:${crypto.randomUUID()}`,
        sessionId,
        content,
        userMessageId,
        draft: queuedDraft,
        createdAt: Date.now(),
        sendingNow: immediate,
        ...(optimistic ? { presentedInTranscript: true } : {}),
      };
      if (editPlacement) restoringQueuePlacements.set(userMessageId, { sessionId, ...editPlacement });
      set((state) => {
        const queues = enqueueQueuedPrompt(state.queuedPrompts, item);
        return { queuedPrompts: { ...queues,
          [sessionId]: preserveEditedQueuePositions(sessionId, queues[sessionId] ?? []),
        } };
      });
      pendingAdmissions.set(item.id, userMessageId);
      admissionEvidence.set(userMessageId, { sessionId, observed: false, retired: false });
      let acknowledgedId: string | undefined;
      return api
        .queuePrompt({
          sessionId,
          content,
          userMessageId,
          ...(optimistic ? { idempotencyKey: `immediate:${optimistic.id}` } : {}),
          ...(attachments.length ? { attachments } : {}),
        })
        .then(async (entry) => {
          acknowledgedId = entry.id;
          const sendAfterAdmission = immediate || pendingImmediateQueueIds.delete(item.id);
          if (canceledPendingQueueIds.delete(item.id)) {
            locallyRemovedQueueIds.add(entry.id);
            set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, item.id) }));
            if (optimistic) runtime.retractOptimisticUserMessage(sessionId, optimistic);
            try { await api.removeQueuedPrompt(entry.id); } catch { void get().refreshQueuedPrompts(sessionId); }
            return false;
          }
          const evidence = admissionEvidence.get(userMessageId);
          if (evidence?.retired) {
            pendingAdmissions.delete(item.id);
            set((state) => ({ queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, item.id) }));
            return true;
          }
          // Prefer the newer queue event over the admission-time snapshot.
          entry = evidence?.entry ?? entry;
          if (optimistic) inlineImmediateIds.add(entry.id);
          queuedDrafts.set(entry.id, queuedDraft);
          // The admission is confirmed under the host id now; remember it so a
          // snapshot that arrives before `userMessageId` is echoed still claims
          // this submission instead of drawing a second card.
          pendingAdmissions.delete(item.id);
          const durableRow = toQueuedPrompt(
            optimistic && !entry.userMessageId ? { ...entry, userMessageId: optimistic.id } : entry,
          );
          const localQueue = get().queuedPrompts[sessionId] ?? [];
          const pendingIndex = localQueue.findIndex((row) => row.id === item.id);
          const localReorder =
            pendingIndex >= 0 && !editPlacement
              ? {
                  target:
                    pendingIndex > 0
                      ? localQueue[pendingIndex - 1]
                      : localQueue[pendingIndex + 1],
                  placement: pendingIndex > 0 ? "after" as const : "before" as const,
                }
              : undefined;
          set((state) => {
            const queue = state.queuedPrompts[sessionId] ?? [];
            const index = queue.findIndex((row) => row.id === item.id);
            if (index >= 0) {
              const nextQueue = queue.slice();
              nextQueue[index] = durableRow;
              return { queuedPrompts: { ...state.queuedPrompts, [sessionId]: preserveEditedQueuePositions(sessionId, nextQueue) } };
            }
            const next = removeQueuedPrompt(state.queuedPrompts, sessionId, item.id);
            return entry.position > 0
              ? {
                  queuedPrompts: {
                    ...next,
                    [sessionId]: preserveEditedQueuePositions(sessionId, [
                      ...(next[sessionId] ?? []).filter((row) => row.id !== entry.id),
                      durableRow,
                    ]),
                  },
                }
              : { queuedPrompts: next };
          });
          // A pending row can be reordered before Host admission finishes. Once
          // it has a durable ID, persist the same local placement when its
          // neighbour is already durable; the UI does not wait for this RPC.
          if (localReorder?.target && !isPendingQueuedPrompt(localReorder.target)) {
            try {
              await api.reorderQueuedPrompt(entry.id, {
                sessionId,
                targetId: localReorder.target.id,
                placement: localReorder.placement,
              });
            } catch {
              get().showToast(i18n.t("chat.queueReorderChanged"), { variant: "info" });
            }
          }
          // Queue edits are accepted at the tail by the Host. Restore the
          // captured slot before refreshing the mirror, so an edited task does
          // not silently jump behind every later task.
          if (editPlacement) {
            try {
              const result = await api.reorderQueuedPrompt(entry.id, {
                sessionId,
                targetId: editPlacement.targetId,
                placement: editPlacement.placement,
              });
              editedQueuePlacements.delete(sessionId);
              if (!result.moved) {
                get().showToast(i18n.t("chat.queueReorderChanged"), { variant: "info" });
              }
            } catch {
              editedQueuePlacements.delete(sessionId);
              get().showToast(i18n.t("chat.queueReorderChanged"), { variant: "info" });
            } finally {
              restoringQueuePlacements.delete(userMessageId);
            }
          }
          void get().refreshQueuedPrompts(sessionId);
          // An immediate submission must be dispatched even when the Host
          // admits it at queue position zero. The old position guard treated
          // the head as ordinary queued work, so Ctrl+Enter appeared to do
          // nothing precisely for the first queue item.
          if (sendAfterAdmission) {
            const steered = await sendNow(sessionId, entry.id, expectedTurnId, optimistic);
            // Use the original object: a confirmed Host echo is never retractable.
            if (!steered && optimistic) runtime.retractOptimisticUserMessage(sessionId, optimistic);
          }
          return true;
        })
        .catch((error) => {
          pendingImmediateQueueIds.delete(item.id);
          if (canceledPendingQueueIds.delete(item.id)) return false;
          if (optimistic) runtime.retractOptimisticUserMessage(sessionId, optimistic);
          set((state) => ({
            queuedPrompts: removeQueuedPrompt(
              state.queuedPrompts,
              sessionId,
              item.id,
            ),
          }));
          get().showToast(queueFailure(error).message, { variant: "error" });
          return false;
        })
        .finally(() => {
          pendingImmediateQueueIds.delete(item.id);
          canceledPendingQueueIds.delete(item.id);
          pendingAdmissions.delete(item.id);
          admissionEvidence.delete(userMessageId);
          restoringQueuePlacements.delete(userMessageId);
        })
        .finally(() => {
          if (!optimistic) return;
          inlineImmediateIds.delete(optimistic.id);
          if (acknowledgedId) inlineImmediateIds.delete(acknowledgedId);
          set((state) => ({ queuedPrompts: {
            ...state.queuedPrompts,
            [sessionId]: (state.queuedPrompts[sessionId] ?? []).map((row) =>
              row.id === acknowledgedId || row.userMessageId === optimistic.id
                ? { ...row, presentedInTranscript:
                    row.queueStatus !== "ambiguous" && row.queueStatus !== "delivered" &&
                    Boolean((state.activeSessionId === sessionId ? state.messages : runtime.sessionTranscriptCache.get(sessionId))
                      ?.some((message) => message.id === optimistic.id)) } : row),
          } }));
        });
    },

    removeQueuedPrompt: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      await detachQueuedPrompt(sessionId, promptId);
    },

    /** Return one waiting row to the composer as an editable draft. */
    editQueuedPrompt: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      if (editingQueue || get().composerPrefill) {
        get().showToast(i18n.t("chat.editQueuedPromptBusy"), { variant: "info" });
        return;
      }
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isQueueMutationLocked(item)) return;
      const queue = get().queuedPrompts[sessionId] ?? [];
      const index = queue.findIndex((row) => row.id === promptId);
      const nextWaiting = queue.slice(index + 1).find((row) => !isPendingQueuedPrompt(row));
      const previousWaiting = queue.slice(0, index).findLast((row) => !isPendingQueuedPrompt(row));
      const placement = nextWaiting
        ? { targetId: nextWaiting.id, placement: "before" as const }
        : previousWaiting
          ? { targetId: previousWaiting.id, placement: "after" as const }
          : undefined;
      const restored: ComposerPrefill = {
        sessionId,
        onlyWhenEmpty: true,
        text: item.draft.text,
        fileReferences: item.draft.fileReferences.map((reference) => ({
          ...reference,
        })),
      };
      editingQueue = true;
      try {
        if (await detachQueuedPrompt(sessionId, promptId, "edit")) {
          editedQueuePlacements.delete(sessionId);
          if (placement) editedQueuePlacements.set(sessionId, placement);
          set({ composerPrefill: restored });
        }
      } finally {
        editingQueue = false;
      }
    },

    /** Move one waiting row past its neighbour; promoted rows stay locked. */
    moveQueuedPrompt: async (promptId, direction) => {
      const sessionId = get().activeSessionId;
      if (!sessionId || reorderRequests.has(sessionId) || (typeof direction !== "string" && direction.sessionId !== sessionId)) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || !canReorderQueuedPrompt(item)) return;
      const before = get().queuedPrompts;
      const moved = reorderQueuedPrompt(
        before,
        sessionId,
        promptId,
        direction,
      );
      // A promoted neighbour means the row already sits at its block boundary.
      if (moved === before) return;
      // Paint the new order before IPC completes. The old implementation waited
      // for the host and immediately refreshed the queue, so the drag preview
      // disappeared and the old order came back while the request was still in
      // flight. Keep the confirmed order for rollback if the host rejects it.
      set({ queuedPrompts: moved });
      if (isPendingQueuedPrompt(item)) return;
      reorderRequests.add(sessionId);
      let confirmed = false;
      try {
        const result = await api.reorderQueuedPrompt(promptId, direction);
        confirmed = result.moved;
        if (!confirmed) {
          set({ queuedPrompts: before });
          get().showToast(i18n.t("chat.queueReorderChanged"), { variant: "info" });
        }
      } catch (error) {
        set({ queuedPrompts: before });
        const message = queueFailure(error).message;
        const changed = /only a queued turn can be reordered|turn .+ is unknown/i.test(message);
        get().showToast(changed ? i18n.t("chat.queueReorderChanged") : message, {
          variant: changed ? "info" : "error",
        });
      } finally {
        // A successful reorder is already reflected locally and the host emits
        // the authoritative queue event. Refresh only on failure; an immediate
        // list call can race the host's write and restore the old order.
        if (!confirmed) await get().refreshQueuedPrompts(sessionId);
        reorderRequests.delete(sessionId);
      }
    },

    sendQueuedNow: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item) return;
      if (isPendingQueuedPrompt(item)) {
        pendingImmediateQueueIds.add(promptId);
        set((state) => ({ queuedPrompts: {
          ...state.queuedPrompts,
          [sessionId]: (state.queuedPrompts[sessionId] ?? []).map((row) =>
            row.id === promptId ? { ...row, sendingNow: true } : row),
        } }));
        return;
      }
      if (item.sendingNow || item.queueStatus === "sending") return;
      const state = get();
      const expectedTurnId =
        state.runningSessions[sessionId] === true
          ? state.agentStatuses[sessionId]?.currentTurnId ?? null
          : null;
      await sendNow(sessionId, promptId, expectedTurnId);
    },

    refreshQueuedPrompts: async (sessionId) => {
      const refresh = Symbol();
      queueRefreshes.set(sessionId, refresh);
      try {
        const { entries } = await api.listQueuedPrompts(sessionId);
        const legacy = entries.filter(isLegacyContinuePrompt);
        await Promise.allSettled(legacy.map((entry) => api.removeQueuedPrompt(entry.id)));
        const current = entries.filter((entry) => !isLegacyContinuePrompt(entry));
        if (queueRefreshes.get(sessionId) === refresh) applyQueueEntries(sessionId, current);
      } catch {
        // The next queue event resynchronizes the mirror.
      } finally {
        if (queueRefreshes.get(sessionId) === refresh) queueRefreshes.delete(sessionId);
      }
    },

    applyQueueChanged: (event: AgentQueueChangedEvent) => {
      // An event is newer than any list request that was already in flight.
      queueRefreshes.delete(event.sessionId);
      const dispatch = event.dispatch;
      if (dispatch && dispatch.entry.sessionId === event.sessionId) {
        const { entry, status } = dispatch;
        const key = JSON.stringify([event.sessionId, entry.id]);
        const messageId = entry.userMessageId ?? entry.sessionMessageId ?? entry.id;
        if (status === "starting") {
          const state = get();
          const messages = state.activeSessionId === event.sessionId ? state.messages
            : runtime.sessionTranscriptCache.get(event.sessionId) ?? state.retainedTranscripts?.[event.sessionId] ?? [];
          const existing = messages.find(message => message.id === messageId);
          const ownsProvisional = existing && runtime.optimisticUserMessageIds?.(event.sessionId).has(messageId);
          if (!startingQueueMessages.has(key) && (!existing || ownsProvisional)) {
            const local = (state.queuedPrompts[event.sessionId] ?? []).find(row =>
              row.id === entry.id || row.userMessageId === messageId);
            const message = queuedTurnStartingMessage(existing ?? optimisticUserMessage(messageId, entry.content,
              local?.draft.fileReferences ?? entry.attachments ?? [], entry.createdAt));
            startingQueueMessages.set(key, message);
            runtime.insertOptimisticUserMessage(event.sessionId, message);
          }
        } else {
          const pending = startingQueueMessages.get(key);
          startingQueueMessages.delete(key);
          // Identity-checked retraction never deletes an already persisted echo.
          if (status === "failed") {
            if (pending) runtime.retractOptimisticUserMessage(event.sessionId, pending);
            if (dispatch.error) get().showToast(dispatch.error, { variant: "error" });
          }
        }
      }
      const legacy = event.entries.filter(isLegacyContinuePrompt);
      if (legacy.length) {
        void Promise.allSettled(legacy.map((entry) => api.removeQueuedPrompt(entry.id)));
      }
      applyQueueEntries(
        event.sessionId,
        event.entries.filter((entry) => !isLegacyContinuePrompt(entry)),
      );
    },

    steerPrompt: async (content, draft, yieldWait = false) => {
      if (!draftAttachmentsReady(draft)) return false;
      const state = get();
      const sessionId = state.activeSessionId;
      const expectedTurnId = sessionId ? state.agentStatuses[sessionId]?.currentTurnId : undefined;
      if (
        !sessionId || !state.runningSessions[sessionId] ||
        state.pendingPlans[sessionId]?.status === "pending"
      ) {
        get().showToast(i18n.t("chat.steeringUnavailable"), { variant: "info" });
        return false;
      }
      // The user can guide a turn before runtime status publishes its ID.
      // Let the durable immediate queue resolve that boundary; never invent a
      // turn identity or silently discard the draft while connecting.
      if (!expectedTurnId) return get().enqueuePrompt(content, draft, sessionId, true);
      const message = optimisticUserMessage(
        crypto.randomUUID(), content, draft?.fileReferences ?? [],
      );
      message.steering = true;
      runtime.insertOptimisticUserMessage(sessionId, message);
      try {
        await api.steer({
          sessionId, expectedTurnId, content, messageId: message.id,
          yield: yieldWait,
          attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
        });
        return true;
      } catch (error) {
        runtime.retractOptimisticUserMessage(sessionId, message);
        const failure = messageErrorFromUnknown(error);
        get().showToast(
          failure.code === "TURN_NOT_FOUND"
            ? i18n.t("chat.steeringUnavailable")
            : failure.message,
          { variant: "error" },
        );
        return false;
      }
    },

    sendPrompt: async (content, draft, requestedSessionId, immediate = false) => {
      if (isRemoteProjectPath(get().workspace?.path)) return false;
      if (!draftAttachmentsReady(draft)) return false;
      let sessionId = requestedSessionId ?? get().activeSessionId;
      const submissionKey = sessionId ? `session:${sessionId}` : "draft";
      // Initial admission, ordinary queueing and steering are independent.
      // A slow first connection must not block follow-ups or other sessions.
      const followUp = Boolean(sessionId && get().runningSessions[sessionId]);
      const submissions = followUp
        ? immediate ? pendingImmediateSubmissions : pendingQueueSubmissions
        : pendingSubmissions;
      if (submissions.has(submissionKey) || (!followUp && (
        pendingQueueSubmissions.has(submissionKey) || pendingImmediateSubmissions.has(submissionKey)
      ))) return false;
      submissions.add(submissionKey);
      let materializedKey: string | undefined;
      try {
        if (sessionId && get().pendingPlans[sessionId]?.status === "pending") {
          return false;
        }
        if (!sessionId) {
          // Let materialization join an explicit New Chat before starting a
          // navigation intent. Superseding it here would drop the binding.
          const createdId = await materializeDraftSession();
          if (!createdId) return false;
          sessionId = createdId;
          const key = `session:${createdId}`;
          if (pendingSubmissions.has(key)) return false;
          pendingSubmissions.add(key);
          materializedKey = key;
        }
        if (!sessionId) throw new Error(i18n.t("errors.noActiveSession"));
        if (get().pendingPlans[sessionId]?.status === "pending") return false;
        // Queue promotion/admission can precede the running-status event. A
        // fresh composer send must not bypass older accepted input in that gap.
        const queueHandoff = (get().queuedPrompts[sessionId] ?? []).length > 0 ||
          [...immediateSessions.values()].includes(sessionId);
        if (get().runningSessions[sessionId] || queueHandoff) {
          // Native Pi children have no Desktop prompt queue. Reject the send
          // here so the caller restores the draft instead of round-tripping a
          // queue item the backend refuses.
          if (
            get().sessions.find((session) => session.id === sessionId)?.source ===
            "pi-native"
          ) {
            get().showToast(i18n.t("chat.nativeSessionBusy"), { variant: "info" });
            return false;
          }
          if (immediate && get().runningSessions[sessionId] && sessionId === get().activeSessionId) {
            // Ctrl+Enter is an explicit same-turn steering action while the
            // current turn still has an identity. During a reconnect the
            // coarse running flag can remain true after the turn id has been
            // cleared; steering would then return before inserting any row,
            // making the shortcut appear to do nothing. Fall back to the
            // immediate queue path in that gap so the user message is painted
            // synchronously and is delivered when the host is ready.
            const currentTurnId = get().agentStatuses[sessionId]?.currentTurnId;
            // steerPrompt takes ownership synchronously, with its own message ID.
            // Release this admission guard in finally before awaiting the receipt.
            if (currentTurnId) return get().steerPrompt(content, draft);
          }
          const admission = get().enqueuePrompt(content, draft, sessionId, immediate);
          if (immediate) return admission;
          return await admission;
        }
        const startedIn = sessionId;
        const messageCountBeforeSend =
          startedIn === get().activeSessionId
            ? get().messages.length
            : runtime.sessionTranscriptCache.get(startedIn)?.length ?? 0;
        const submission: SubmittedComposerDraft = {
          messageCountBeforeSend,
          draft: draft
            ? {
                text: draft.text,
                fileReferences: draft.fileReferences.map((reference) => ({
                  ...reference,
                })),
              }
            : { text: content, fileReferences: [] },
        };
        runtime.submittedComposerDrafts.set(startedIn, submission);
        // Paint the submitted prompt before publishing the running flag. The
        // latter can trigger a transcript/status render on its own; inserting
        // first prevents Ctrl+Enter from briefly showing only reconnect or
        // timing feedback while the user row is still waiting for the next
        // store commit.
        const optimisticMessage = optimisticUserMessage(
          crypto.randomUUID(),
          content,
          submission.draft.fileReferences,
        );
        const previousResult = get().latestTurnResults?.[startedIn];
        const previousOutcome = get().sessionOutcomes?.[startedIn];
        const previousTurnId = get().agentStatuses[startedIn]?.currentTurnId;
        runtime.insertOptimisticUserMessage(startedIn, optimisticMessage);
        set((state) => ({
          isRunning: state.activeSessionId === startedIn ? true : state.isRunning,
          ...(state.activeSessionId === startedIn ? {
            error: null,
            errorCode: null,
            errorRetriable: null,
          } : {}),
          runningSessions: { ...state.runningSessions, [startedIn]: true },
          latestTurnResults: withoutRecordKey(state.latestTurnResults, startedIn),
          sessionOutcomes: withoutRecordKey(state.sessionOutcomes, startedIn),
        }));
        let fallbackTitlePromise: Promise<void> | undefined;
        try {
          const current = get().sessions.find((session) => session.id === sessionId);
          if (current && isDefaultSessionTitle(current.title) && !get().sessionMeta[sessionId]?.manualTitle) {
            const nextTitle = promptFallbackSessionTitle(
              content,
              untitledTaskTitle(),
            );
            fallbackTitlePromise = api
              .applyAutomaticTitle(sessionId, nextTitle, current.title, "fallback")
              .then(() => get().refreshSessions())
              .catch(() => {
                // Non-fatal title fallback.
              });
          }
          if (get().pendingPlans[sessionId]?.status === "pending") {
            runtime.submittedComposerDrafts.delete(startedIn);
            runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
            set((state) => ({
              isRunning:
                state.activeSessionId === startedIn ? false : state.isRunning,
              runningSessions: { ...state.runningSessions, [startedIn]: false },
            }));
            return false;
          }
          const submissionRecord = runtime.submittedComposerDrafts.get(startedIn);
          if (submissionRecord?.abortResolution && (await submissionRecord.abortResolution)) {
            runtime.submittedComposerDrafts.delete(startedIn);
            return false;
          }
          await api.prompt({
            sessionId,
            content,
            messageId: optimisticMessage.id,
            viewingSessionId: viewingSessionIdForPrompt(get(), sessionId),
            attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
          });
          // The accepted first prompt is already projected optimistically, so
          // title generation can run beside the main turn instead of waiting
          // for a potentially long agent_end. The terminal trigger remains a
          // retry path when this one-shot fails. Let the fallback write settle
          // first so it cannot overwrite a faster model-generated title.
          void (fallbackTitlePromise ?? Promise.resolve()).then(() =>
            triggerAutoTitleSummarization(startedIn),
          );
          const submitted = runtime.submittedComposerDrafts.get(startedIn);
          if (submitted?.abortResolution && (await submitted.abortResolution)) {
            return false;
          }
          return true;
        } catch (error) {
          runtime.submittedComposerDrafts.delete(startedIn);
          const failure = queueFailure(error);
          const originalError = messageErrorFromUnknown(error);
          if (originalError.code === "APP_DEGRADED" && failure.sessionPersistencePending) {
            runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
            set((state) => {
              // Only roll back our provisional state. A later event owns its turn.
              const current = state.agentStatuses[startedIn]?.currentTurnId;
              if (state.latestTurnResults[startedIn] || (current && current !== previousTurnId)) return {};
              return {
                isRunning: state.activeSessionId === startedIn ? false : state.isRunning,
                runningSessions: { ...state.runningSessions, [startedIn]: false },
                ...(previousResult && { latestTurnResults: { ...state.latestTurnResults, [startedIn]: previousResult } }),
                ...(previousOutcome && { sessionOutcomes: { ...state.sessionOutcomes, [startedIn]: previousOutcome } }),
              };
            });
            get().showToast(i18n.t("chat.sessionSavePending"), { variant: "info" });
            return false;
          }
          if (originalError.code === "AGENT_BUSY" && !failure.capacity) {
            // The IPC admission guard rejected before persisting this input.
            // Keep the real active turn and let the composer restore its draft.
            runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
            get().showToast(originalError.message, { variant: "info" });
            return false;
          }
          const admissionFailure = [
            "HOST_UNAVAILABLE",
            "AGENT_UNAVAILABLE",
            "APP_DEGRADED",
            "INVALID_ARGUMENT",
            "WORKSPACE_REQUIRED",
            "PATH_OUTSIDE_WORKSPACE",
          ].includes(originalError.code);
          const acceptedByHost = !failure.capacity && !admissionFailure;
          // Once the request reached the model/provider, the user turn is a
          // real conversational event even if its response failed. Keep it in
          // the transcript, do not restore it into the composer, and append
          // the classified error below it. Restoring that draft made every
          // later Enter resubmit the already displayed failed turn.
          if (!acceptedByHost) {
            runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
          } else {
            runtime.forgetOptimisticUserMessage(startedIn, optimisticMessage.id);
          }
          const messageError = failure.capacity ? { ...originalError, message: failure.message } : originalError;
          if (failure.capacity) {
            get().showToast(failure.message, { variant: "error" });
          }
          const errorRow = assistantErrorMessage(messageError);
          if (get().activeSessionId !== startedIn) {
            const rows = runtime.sessionTranscriptCache.get(startedIn) ?? get().retainedTranscripts[startedIn] ?? [];
            runtime.cacheSessionTranscript(startedIn, [...rows, errorRow]);
          }
          set((state) => {
            const status = state.agentStatuses[startedIn];
            // Submission cleared the preceding result. A result now present was
            // published by the terminal event and owns the real turn identity.
            const terminal = state.latestTurnResults[startedIn];
            const turnId = terminal?.turnId ?? status?.currentTurnId ?? `${startedIn}:${optimisticMessage.id}`;
            const newerTurn = terminal && status?.currentTurnId && status.currentTurnId !== terminal.turnId;
            return {
              ...(!newerTurn ? {
                isRunning: state.activeSessionId === startedIn ? false : state.isRunning,
                runningSessions: { ...state.runningSessions, [startedIn]: false },
                agentStatuses: status ? {
                  ...state.agentStatuses,
                  [startedIn]: { ...status, isRunning: false, currentTurnId: undefined, turnStartedAt: undefined, activity: undefined },
                } : state.agentStatuses,
                latestTurnResults: {
                  ...state.latestTurnResults,
                  [startedIn]: terminal ?? {
                    status: "failed" as const,
                    turnId,
                    finishedAt: Date.now(),
                    errorCode: messageError.code,
                  },
                },
                sessionOutcomes: { ...state.sessionOutcomes, [startedIn]: "failed" as const },
              } : {}),
              ...(state.activeSessionId === startedIn
                ? { messages: [...state.messages, errorRow] }
                : {}),
            };
          });
          return acceptedByHost;
        }
      } catch (error) {
        // Keep sendPrompt's Promise<boolean> contract so the composer can
        // restore a draft cleared before submission, even on unexpected setup errors.
        const failure = queueFailure(error);
        if (failure.capacity) get().showToast(failure.message, { variant: "error" });
        return false;
      } finally {
        submissions.delete(submissionKey);
        if (materializedKey) pendingSubmissions.delete(materializedKey);
      }
    },
  };
}
