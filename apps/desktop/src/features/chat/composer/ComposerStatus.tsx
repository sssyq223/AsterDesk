import { useEffect, useMemo, useRef, useState, type DragEvent, type UIEvent, type WheelEvent } from "react";
import { Bot } from "lucide-react";
import { QueuedPromptActionIcon, QueuedPromptList, QueuedPromptRow } from "@asterdesk/chat-ui/transcript";
import type { TFunction } from "i18next";
import { TooltipButton } from "../../../components/ui";
import {
  IconFolder,
  IconX,
} from "../../../components/icons";
import type { ComposerDropItem } from "../../../lib/composer-drop";
import type { QueuedCollaborationMessage } from "../../../lib/queued-collaboration";
import { useQueuedCollaborationMessages } from "./hooks/useQueuedCollaborationMessages";
import {
  canReorderQueuedPrompt,
  QUEUE_DRAG_MIME,
  isPendingQueuedPrompt,
  isPromotedQueuedPrompt,
  readQueueDrag,
  reorderQueuedPrompt,
  isQueueMutationLocked,
  isUserQueuedPrompt,
  type QueuedPrompt,
  type QueuedPromptDirection,
} from "../../../lib/queued-prompts";

const QUEUED_PROMPT_ROW_HEIGHT = 34;
const QUEUED_PROMPT_WHEEL_STEP_ROWS = 1;
type QueueDragPreview = {
  sourceId: string;
  targetId: string;
  sessionId: string;
  placement: "before" | "after";
};


function snapQueuedPromptScroll(element: HTMLDivElement, behavior: ScrollBehavior = "auto") {
  const max = Math.max(
    0,
    Math.floor((element.scrollHeight - element.clientHeight) / QUEUED_PROMPT_ROW_HEIGHT) * QUEUED_PROMPT_ROW_HEIGHT,
  );
  const next = Math.min(
    max,
    Math.max(0, Math.round(element.scrollTop / QUEUED_PROMPT_ROW_HEIGHT) * QUEUED_PROMPT_ROW_HEIGHT),
  );
  if (Math.abs(element.scrollTop - next) < 0.5) return;
  element.scrollTo({ top: next, behavior });
}

export type ComposerStatusProps = {
  t: TFunction;
  sessionId?: string;
  isRunning?: boolean;
  isAssistantSession?: boolean;
  queuedPrompts: readonly QueuedPrompt[];
  queuedCollaborationMessages?: readonly QueuedCollaborationMessage[];
  cancelQueuedCollaboration?: (messageId: string) => Promise<void>;
  queuePaused?: "context-too-large" | "context-compaction-failed";
  compactContext: () => Promise<void>;
  removeQueuedPrompt: (id: string) => void;
  moveQueuedPrompt: (id: string, direction: QueuedPromptDirection) => Promise<void>;
  editQueuedPrompt: (id: string) => void;
  sendQueuedNow: (id: string) => Promise<void>;
  approvalPending: boolean;
  enhancementError: { message: string; code: string } | null;
  clearEnhancementError: () => void;
  droppedDirectories: ComposerDropItem[];
  openDroppedFolderAsProject: () => Promise<void>;
  insertDroppedDirectoryPaths: () => void;
  dismissDroppedDirectories: () => void;
};

export function ComposerStatus({
  t,
  sessionId,
  isRunning = false,
  isAssistantSession = false,
  queuedPrompts: allQueuedPrompts,
  queuedCollaborationMessages: externalCollaborationMessages,
  cancelQueuedCollaboration: externalCancelCollaboration,
  queuePaused,
  compactContext,
  removeQueuedPrompt,
  moveQueuedPrompt,
  editQueuedPrompt,
  sendQueuedNow,
  approvalPending,
  enhancementError,
  clearEnhancementError,
  droppedDirectories,
  openDroppedFolderAsProject,
  insertDroppedDirectoryPaths,
  dismissDroppedDirectories,
}: ComposerStatusProps) {
  const observedCollaboration = useQueuedCollaborationMessages({
    sessionId,
    isRunning,
    enabled: externalCollaborationMessages === undefined && Boolean(sessionId && !isAssistantSession),
  });
  const collaborationItems = externalCollaborationMessages ?? observedCollaboration.items;
  const cancellingCollaborationIds = observedCollaboration.cancellingIds;
  const cancelCollaborationMessage = externalCancelCollaboration ?? observedCollaboration.cancelMessage;
  // Ctrl+Enter and Send now stay invisible while their transport is in flight;
  // an ambiguous/delivered receipt becomes visible again for reconciliation.
  const queuedPrompts = useMemo(
    () => {
      const visible = allQueuedPrompts.filter((item) =>
        isUserQueuedPrompt(item) &&
        !item.presentedInTranscript &&
        !item.sendingNow &&
        item.queueStatus !== "sending",
      );
      // Queue admission and the streaming transcript can publish the same
      // user row in two snapshots (pending id first, durable id second). Keep
      // one card for the stable message identity and prefer the durable row;
      // this removes the one-frame duplicate without coalescing two prompts
      // that merely have identical text.
      const byMessage = new Map<string, QueuedPrompt>();
      for (const item of visible) {
        const key = item.sessionMessageId ?? item.userMessageId ?? `queue:${item.id}`;
        const previous = byMessage.get(key);
        if (!previous || (isPendingQueuedPrompt(previous) && !isPendingQueuedPrompt(item))) {
          byMessage.set(key, item);
        }
      }
      // Array.from keeps this stable under downleveled test transpiles, where
      // spreading a Map iterator silently yields an empty array.
      return Array.from(byMessage.values());
    },
    [allQueuedPrompts],
  );
  const [dragPreview, setDragPreview] = useState<QueueDragPreview | null>(null);
  const dragSourceRef = useRef<{ sessionId: string; id: string } | null>(null);
  const dragDropPendingRef = useRef(false);
  const dragPreviewRef = useRef<QueueDragPreview | null>(null);
  const [dragging, setDragging] = useState(false);
  const readActiveDragSource = (event: DragEvent<HTMLDivElement>) =>
    readQueueDrag(event.dataTransfer.getData(QUEUE_DRAG_MIME)) ?? dragSourceRef.current;
  // Keep hit targets stationary throughout native drag. A reflowed preview can
  // move the source under the pointer, making drop target itself and undoing it.
  const renderedPrompts = queuedPrompts;
  const clearDragPreview = () => {
    dragPreviewRef.current = null;
    setDragPreview(null);
  };
  const previewDrop = (event: DragEvent<HTMLDivElement>, targetId: string, placement: "before" | "after") => {
    if (!event.dataTransfer.types.includes(QUEUE_DRAG_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    if (dragDropPendingRef.current) { event.dataTransfer.dropEffect = "none"; return; }
    const source = readActiveDragSource(event);
    const queues = source ? { [source.sessionId]: allQueuedPrompts.filter(row => row.sessionId === source.sessionId) } : null;
    const candidate = source && queues ? reorderQueuedPrompt(queues, source.sessionId, source.id,
      { sessionId: source.sessionId, targetId, placement }) : queues;
    if (!source || !queues || candidate === queues || !queuedPrompts.some(row => row.id === source.id && row.sessionId === source.sessionId)) {
      event.dataTransfer.dropEffect = "none";
      clearDragPreview();
      return;
    }
    const next = { sourceId: source.id, sessionId: source.sessionId, targetId, placement };
    dragPreviewRef.current = next;
    setDragPreview(previous => previous?.sourceId === next.sourceId && previous.targetId === next.targetId &&
      previous.placement === next.placement && previous.sessionId === next.sessionId ? previous : next);
    event.dataTransfer.dropEffect = "move";
  };
  const commitDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes(QUEUE_DRAG_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    if (dragDropPendingRef.current) return;
    const source = readActiveDragSource(event);
    const planned = dragPreviewRef.current;
    if (!source || !planned || planned.sourceId !== source.id || planned.sessionId !== source.sessionId) {
      clearDragPreview();
      return;
    }
    const queues = { [source.sessionId]: allQueuedPrompts.filter(row => row.sessionId === source.sessionId) };
    const direction = { sessionId: source.sessionId, targetId: planned.targetId, placement: planned.placement };
    if (reorderQueuedPrompt(queues, source.sessionId, source.id, direction) === queues) {
      clearDragPreview();
      return;
    }
    dragDropPendingRef.current = true;
    dragSourceRef.current = null;
    setDragging(false);
    clearDragPreview();
    void Promise.resolve().then(() => moveQueuedPrompt(source.id, direction)).finally(() => {
      dragDropPendingRef.current = false;
    });
  };
  const dropAfterLast = commitDrop;
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const queueSnapTimer = useRef<number | null>(null);
  const scheduleQueueScrollSnap = (element: HTMLDivElement) => {
    if (typeof window === "undefined") return;
    if (queueSnapTimer.current !== null) window.clearTimeout(queueSnapTimer.current);
    queueSnapTimer.current = window.setTimeout(() => {
      queueSnapTimer.current = null;
      snapQueuedPromptScroll(element);
    }, 80);
  };
  const handleQueueScroll = (event?: UIEvent<HTMLDivElement>) => {
    if (event) scheduleQueueScrollSnap(event.currentTarget);
  };
  const handleQueueWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0) return;
    const element = event.currentTarget;
    const max = Math.max(0, Math.floor((element.scrollHeight - element.clientHeight) / QUEUED_PROMPT_ROW_HEIGHT) * QUEUED_PROMPT_ROW_HEIGHT);
    if (max === 0) return;
    event.preventDefault();
    if (typeof window !== "undefined" && queueSnapTimer.current !== null) {
      window.clearTimeout(queueSnapTimer.current);
      queueSnapTimer.current = null;
    }
    const current = Math.round(element.scrollTop / QUEUED_PROMPT_ROW_HEIGHT) * QUEUED_PROMPT_ROW_HEIGHT;
    const direction = event.deltaY > 0 ? 1 : -1;
    const next = Math.min(
      max,
      Math.max(0, current + direction * QUEUED_PROMPT_WHEEL_STEP_ROWS * QUEUED_PROMPT_ROW_HEIGHT),
    );
    element.scrollTo({ top: next, behavior: "auto" });
  };
  useEffect(() => {
    const element = queueScrollRef.current;
    if (!element || typeof element.addEventListener !== "function") return;
    const snap = () => snapQueuedPromptScroll(element);
    element.addEventListener("scrollend", snap);
    return () => element.removeEventListener("scrollend", snap);
  }, [queuedPrompts.length]);
  useEffect(() => () => {
    if (typeof window !== "undefined" && queueSnapTimer.current !== null) window.clearTimeout(queueSnapTimer.current);
  }, []);
  return (
    <>
      {queuePaused ? (
        <div className="composer-queue-paused" role="alert">
          <span>
            {t("contextCompaction.queuePaused", {
              defaultValue: "Queue paused after a context error; queued drafts are preserved.",
            })}
          </span>
          <button
            type="button"
            className="composer-queue-paused-action"
            onClick={() => void compactContext()}
          >
            {t("contextCompaction.compactAndResume", {
              defaultValue: "Compact context and continue",
            })}
          </button>
        </div>
      ) : null}
      {queuedPrompts.length || collaborationItems.length ? (
        <QueuedPromptList
          ref={queueScrollRef}
          reordering={dragging}
          aria-label={t("chat.queuedPrompts")}
          onScroll={handleQueueScroll}
          onWheel={handleQueueWheel}
          onDragEnd={() => {
            dragSourceRef.current = null;
            setDragging(false);
            clearDragPreview();
          }}
          onDragLeave={(event) => {
            const target = event.relatedTarget;
            if (!(target instanceof Node) || !event.currentTarget.contains(target)) clearDragPreview();
          }}
          onDragOver={(event) => {
            // Space between rows still represents the last accepted insertion.
            if (event.dataTransfer.types.includes(QUEUE_DRAG_MIME) && dragPreviewRef.current) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            }
          }}
          onDrop={commitDrop}
        >
          {renderedPrompts.map((item) => {
            const label =
              item.content.trim() ||
              item.draft.fileReferences.map((reference) => reference.name).join(", ") ||
              t("chat.queuedPromptEmpty");
            const receiptLabel = item.queueStatus === "delivered" ? t("chat.queueReceiptAccepted")
              : item.queueStatus === "ambiguous" ? t("chat.queueReceiptUnconfirmed") : undefined;
            const priority = isPromotedQueuedPrompt(item);
            const mutationLocked = isQueueMutationLocked(item);
            const sending = Boolean(item.sendingNow) || item.queueStatus === "sending";
            const draggable = canReorderQueuedPrompt(item) && queuedPrompts.length > 1;
            const sendNowLocked = approvalPending || sending;
            // Priority is durable ordering; steering feedback is per RPC/row.
            const pendingLabel = item.queueStatus === "delivered" ? t("chat.steeringCleanupPending")
              : sending || item.queueStatus === "ambiguous" ? t("chat.steeringSubmitting") : t("chat.sendNowPending");
            const sendLabel = item.queueStatus === "delivered" ? t("chat.steeringCleanupPending")
              : sending ? t("chat.steeringSubmitting") : t("chat.sendNow");
            const actionLabel = (action: string) =>
              mutationLocked ? `${action} · ${pendingLabel}` : action;
            const dragSource = dragPreview?.sourceId === item.id;
            return (
              <QueuedPromptRow
                key={item.id}
                className={dragSource ? "is-drag-source" : undefined}
                data-drop-position={dragPreview?.targetId === item.id ? dragPreview.placement : undefined}
                data-priority={priority ? "true" : "false"}
                aria-busy={sending}
                onDragOver={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  previewDrop(event, item.id, event.clientY < rect.top + rect.height / 2 ? "before" : "after");
                }}
                onDrop={commitDrop}
                dragHandle={(
                  <button
                    type="button"
                    className="composer-queued-prompt-action composer-queued-prompt-drag"
                    draggable={draggable}
                    disabled={!draggable}
                    title={t("chat.dragQueuedPrompt")}
                    aria-label={t("chat.dragQueuedPrompt")}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    onDragStart={(event) => {
                      if (!draggable) { event.preventDefault(); return; }
                      dragDropPendingRef.current = false;
                      setDragPreview(null);
                      dragSourceRef.current = { sessionId: item.sessionId, id: item.id };
                      dragDropPendingRef.current = false;
                      clearDragPreview();
                      setDragging(true);
                      event.dataTransfer.clearData();
                      event.dataTransfer.setData(QUEUE_DRAG_MIME, JSON.stringify({ sessionId: item.sessionId, id: item.id }));
                      event.dataTransfer.effectAllowed = "move";
                    }}
                    onKeyDown={(event) => {
                      if (!draggable || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                      event.preventDefault();
                      const index = queuedPrompts.indexOf(item);
                      const target = queuedPrompts[index + (event.key === "ArrowUp" ? -1 : 1)];
                      if (target) void moveQueuedPrompt(item.id, {
                        sessionId: item.sessionId, targetId: target.id,
                        placement: event.key === "ArrowUp" ? "before" : "after",
                      });
                    }}
                  >
                    <span aria-hidden="true">⠿</span>
                  </button>
                )}
                summaryTitle={receiptLabel ? `${receiptLabel} · ${label}` : label}
                summary={<>
                  {receiptLabel ? <span role="status">{receiptLabel} · </span> : null}
                  {label}{sending ? <span role="status"> · {t("chat.steeringSubmitting")}</span> : null}
                </>}
                actions={<>
                  <TooltipButton
                    type="button"
                    className="composer-queued-prompt-action composer-queued-prompt-send-now"
                    tooltip={sendLabel}
                    ariaLabel={sendLabel}
                    disabled={sendNowLocked}
                    aria-disabled={sendNowLocked}
                    onClick={() => void sendQueuedNow(item.id)}
                  >
                    <QueuedPromptActionIcon action="send-now" />
                  </TooltipButton>
                  <TooltipButton
                    type="button"
                    className="composer-queued-prompt-action composer-queued-prompt-remove"
                    tooltip={actionLabel(t("chat.removeQueuedPrompt"))}
                    ariaLabel={actionLabel(t("chat.removeQueuedPrompt"))}
                    disabled={mutationLocked}
                    aria-disabled={mutationLocked}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event?.preventDefault?.();
                      event?.stopPropagation?.();
                      void removeQueuedPrompt(item.id);
                    }}
                  >
                    <QueuedPromptActionIcon action="remove" />
                  </TooltipButton>
                  <TooltipButton
                    type="button"
                    className="composer-queued-prompt-action composer-queued-prompt-edit"
                    tooltip={actionLabel(t("chat.editQueuedPrompt"))}
                    ariaLabel={actionLabel(t("chat.editQueuedPrompt"))}
                    disabled={mutationLocked}
                    aria-disabled={mutationLocked}
                    onClick={() => editQueuedPrompt(item.id)}
                  >
                    <QueuedPromptActionIcon action="edit" />
                  </TooltipButton>
                </>}
              />
            );
          })}
          {collaborationItems.map((item) => {
            const senderLabel = item.senderTitle
              ? t("chat.queuedFromSender", { name: item.senderTitle })
              : t("chat.queuedFromAssistant");
            const preview = item.preview || t("chat.queuedPromptEmpty");
            const cancelling = cancellingCollaborationIds.has(item.messageId);
            return (
              <QueuedPromptRow
                key={`collab:${item.messageId}`}
                data-queued-source="collaboration"
                aria-busy={cancelling}
                dragHandle={(
                  <span className="composer-queued-prompt-action" aria-hidden="true">
                    <Bot size={14} strokeWidth={1.75} />
                  </span>
                )}
                summaryTitle={`${senderLabel} · ${preview}`}
                summary={<>
                  <span role="status">{senderLabel} · </span>
                  {preview}
                </>}
                actions={(
                  <TooltipButton
                    type="button"
                    className="composer-queued-prompt-action composer-queued-prompt-remove"
                    tooltip={t("chat.cancelQueuedCollaboration")}
                    ariaLabel={t("chat.cancelQueuedCollaboration")}
                    disabled={cancelling}
                    aria-disabled={cancelling}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event?.preventDefault?.();
                      event?.stopPropagation?.();
                      void cancelCollaborationMessage(item.messageId);
                    }}
                  >
                    <QueuedPromptActionIcon action="remove" />
                  </TooltipButton>
                )}
              />
            );
          })}
          {queuedPrompts.length ? (
            <div
              className="composer-queued-prompts-drop-end"
              data-testid="queued-prompt-drop-end"
              aria-hidden="true"
              onDragOver={(event) => {
                const last = queuedPrompts.at(-1);
                if (last) previewDrop(event, last.id, "after");
              }}
              onDrop={dropAfterLast}
            />
          ) : null}
        </QueuedPromptList>
      ) : null}
      {enhancementError ? (
        <div className="composer-enhancement-error" role="alert">
          <span className="composer-enhancement-error-message">
            {t("chat.enhancementFailed")}: {enhancementError.message}
          </span>
          <code>{enhancementError.code}</code>
          <TooltipButton
            type="button"
            className="composer-enhancement-error-dismiss"
            tooltip={t("chat.dismissEnhancementError")}
            ariaLabel={t("chat.dismissEnhancementError")}
            onClick={clearEnhancementError}
          >
            <IconX size={13} aria-hidden="true" />
          </TooltipButton>
        </div>
      ) : null}
      {droppedDirectories.length ? (
        <div className="composer-directory-drop" role="status">
          <IconFolder size={13} aria-hidden />
          <span className="composer-directory-drop-name">
            {t("project.droppedFolder", {
              count: droppedDirectories.length,
              defaultValue: "Folder dropped",
            })}
          </span>
          <button
            type="button"
            className="composer-directory-drop-action"
            data-action="open-dropped-folder-project"
            onClick={() => void openDroppedFolderAsProject()}
          >
            {t("project.openAsProject", { defaultValue: "Open as project" })}
          </button>
          <button
            type="button"
            className="composer-directory-drop-action"
            data-action="reference-dropped-folder"
            onClick={insertDroppedDirectoryPaths}
          >
            {t("project.referenceFolder", { defaultValue: "Reference folder" })}
          </button>
          <TooltipButton
            type="button"
            className="composer-directory-drop-dismiss"
            tooltip={t("nav.dismissFolderDrop")}
            ariaLabel={t("nav.dismissFolderDrop")}
            onClick={dismissDroppedDirectories}
          >
            <IconX size={13} aria-hidden />
          </TooltipButton>
        </div>
      ) : null}
    </>
  );
}
