import { useEffect, useMemo, useRef, useState, type DragEvent, type UIEvent, type WheelEvent } from "react";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import type { TFunction } from "i18next";
import { TooltipButton } from "../../../components/ui";
import {
  IconArrowUp,
  IconFolder,
  IconMore,
  IconTrash,
  IconPencil,
  IconX,
} from "../../../components/icons";
import type { ComposerDropItem } from "../../../lib/composer-drop";
import {
  canReorderQueuedPrompt,
  QUEUE_DRAG_MIME,
  isPromotedQueuedPrompt,
  readQueueDrag,
  reorderQueuedPrompt,
  isQueueMutationLocked,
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
  queuedPrompts: readonly QueuedPrompt[];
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
  queuedPrompts: allQueuedPrompts,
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
  // Ctrl+Enter and Send now stay invisible while their transport is in flight;
  // an ambiguous/delivered receipt becomes visible again for reconciliation.
  const queuedPrompts = useMemo(
    () => allQueuedPrompts.filter((item) =>
      !item.presentedInTranscript &&
      !item.sendingNow &&
      item.queueStatus !== "sending",
    ),
    [allQueuedPrompts],
  );
  const [menuId, setMenuId] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<QueueDragPreview | null>(null);
  const dragSourceRef = useRef<{ sessionId: string; id: string } | null>(null);
  const dragDropPendingRef = useRef(false);
  const readActiveDragSource = (event: DragEvent<HTMLDivElement>) =>
    readQueueDrag(event.dataTransfer.getData(QUEUE_DRAG_MIME)) ?? dragSourceRef.current;
  const previewOrder = useMemo(() => {
    if (!dragPreview) return null;
    const reordered = reorderQueuedPrompt(
      { [dragPreview.sessionId]: queuedPrompts },
      dragPreview.sessionId,
      dragPreview.sourceId,
      {
        sessionId: dragPreview.sessionId,
        targetId: dragPreview.targetId,
        placement: dragPreview.placement,
      },
    );
    return reordered[dragPreview.sessionId] ?? queuedPrompts;
  }, [dragPreview, queuedPrompts]);
  const dropAfterLast = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes(QUEUE_DRAG_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    const source = readActiveDragSource(event);
    const target = queuedPrompts.at(-1);
    dragSourceRef.current = null;
    if (!source || !target || source.sessionId !== target.sessionId || source.id === target.id || !canReorderQueuedPrompt(target)) return;
    dragDropPendingRef.current = true;
    void moveQueuedPrompt(source.id, {
      sessionId: source.sessionId,
      targetId: target.id,
      placement: "after",
    }).finally(() => {
      dragDropPendingRef.current = false;
      setDragPreview(null);
    });
  };

  const restoreMenuFocus = useRef(true);
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const queueSnapTimer = useRef<number | null>(null);
  const closeMenu = (restoreFocus = true) => {
    restoreMenuFocus.current = restoreFocus;
    setMenuId(null);
  };
  const scheduleQueueScrollSnap = (element: HTMLDivElement) => {
    if (typeof window === "undefined") return;
    if (queueSnapTimer.current !== null) window.clearTimeout(queueSnapTimer.current);
    queueSnapTimer.current = window.setTimeout(() => {
      queueSnapTimer.current = null;
      snapQueuedPromptScroll(element);
    }, 80);
  };
  const handleQueueScroll = (event?: UIEvent<HTMLDivElement>) => {
    closeMenu(false);
    if (event) scheduleQueueScrollSnap(event.currentTarget);
  };
  const handleQueueWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0) return;
    const element = event.currentTarget;
    const max = Math.max(0, Math.floor((element.scrollHeight - element.clientHeight) / QUEUED_PROMPT_ROW_HEIGHT) * QUEUED_PROMPT_ROW_HEIGHT);
    if (max === 0) return;
    event.preventDefault();
    closeMenu(false);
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
  useEffect(() => {
    if (menuId === null) return;
    const item = queuedPrompts.find((candidate) => candidate.id === menuId);
    if (!item || isQueueMutationLocked(item)) {
      restoreMenuFocus.current = false;
      setMenuId(null);
    }
  }, [menuId, queuedPrompts]);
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
      {queuedPrompts.length ? (
        <div
          ref={queueScrollRef}
          className="composer-queued-prompts"
          role="list"
          aria-label={t("chat.queuedPrompts")}
          onScroll={handleQueueScroll}
          onWheel={handleQueueWheel}
          onDragEnd={(event) => {
            dragSourceRef.current = null;
            if (dragDropPendingRef.current) {
              dragDropPendingRef.current = false;
              return;
            }
            setDragPreview(null);
            event.currentTarget.querySelectorAll<HTMLElement>("[data-drop-position]").forEach((row) => {
              delete row.dataset.dropPosition;
            });
          }}
        >
          {queuedPrompts.map((item) => {
            const label =
              item.content.trim() ||
              item.draft.fileReferences.map((reference) => reference.name).join(", ") ||
              t("chat.queuedPromptEmpty");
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
            const currentIndex = queuedPrompts.indexOf(item);
            const visualIndex = previewOrder?.findIndex((row) => row.id === item.id) ?? currentIndex;
            const dragShift =
              previewOrder && dragPreview?.sourceId !== item.id
                ? (visualIndex - currentIndex) * QUEUED_PROMPT_ROW_HEIGHT
                : 0;
            const dragSource = dragPreview?.sourceId === item.id;
            return (
              <div
                key={item.id}
                className={`composer-queued-prompt${dragSource ? " is-drag-source" : ""}`}
                style={dragShift ? { transform: `translateY(${dragShift}px)` } : undefined}
                role="listitem"
                data-testid="queued-prompt"
                data-priority={priority ? "true" : "false"}
                aria-busy={sending}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes(QUEUE_DRAG_MIME)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  event.dataTransfer.dropEffect = draggable ? "move" : "none";
                  const source = readActiveDragSource(event);
                  if (draggable && source && source.id !== item.id && source.sessionId === item.sessionId) {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setDragPreview({
                      sourceId: source.id,
                      targetId: item.id,
                      sessionId: source.sessionId,
                      placement: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
                    });
                  }
                }}
                // Do not clear the preview from a row-level dragleave. The transforms
                // move row hitboxes while dragging, so clearing here makes an upward
                // drag oscillate between the original and previewed layouts.
                onDrop={(event) => {
                  if (!event.dataTransfer.types.includes(QUEUE_DRAG_MIME)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const source = readActiveDragSource(event);
                  if (!draggable || !source || source.sessionId !== item.sessionId) {
                    dragDropPendingRef.current = false;
                    dragSourceRef.current = null;
                    setDragPreview(null);
                    return;
                  }
                  const rect = event.currentTarget.getBoundingClientRect();
                  dragDropPendingRef.current = true;
                  dragSourceRef.current = null;
                  void moveQueuedPrompt(source.id, {
                    sessionId: source.sessionId,
                    targetId: item.id,
                    placement: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
                  }).finally(() => {
                    dragDropPendingRef.current = false;
                    setDragPreview(null);
                  });
                }}
              >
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
                    closeMenu(false);
                    dragDropPendingRef.current = false;
                    setDragPreview(null);
                    dragSourceRef.current = { sessionId: item.sessionId, id: item.id };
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
                <span className="composer-queued-prompt-text" title={label}>
                  {label}{sending ? <span role="status"> · {t("chat.steeringSubmitting")}</span> : null}
                </span>
                <TooltipButton
                  type="button"
                  className="composer-queued-prompt-action composer-queued-prompt-send-now"
                  tooltip={sendLabel}
                  ariaLabel={sendLabel}
                  disabled={sendNowLocked}
                  aria-disabled={sendNowLocked}
                  onClick={() => void sendQueuedNow(item.id)}
                >
                  <IconArrowUp size={14} aria-hidden />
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
                  <IconTrash size={14} aria-hidden />
                </TooltipButton>
                <AnchoredMenu
                  open={menuId === item.id && !mutationLocked}
                  restoreFocus={restoreMenuFocus.current && !mutationLocked}
                  onClose={() => closeMenu()}
                  className="composer-queued-prompt-menu-anchor"
                  menuClassName="composer-queued-prompt-menu"
                  label={t("plugins.moreActions")}
                  role="menu"
                  align="end"
                  side="top"
                  onMenuKeyDown={(event) => {
                    if (event.key === "Tab") {
                      closeMenu(false);
                      return;
                    }
                    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                    event.preventDefault();
                    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
                    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
                    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
                      : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
                    buttons[next]?.focus();
                  }}
                  trigger={(ref) => (
                    <TooltipButton
                      ref={ref}
                      type="button"
                      className="composer-queued-prompt-action composer-queued-prompt-more"
                      tooltip={actionLabel(t("plugins.moreActions"))}
                      ariaLabel={actionLabel(t("plugins.moreActions"))}
                      aria-haspopup="menu"
                      aria-expanded={menuId === item.id && !mutationLocked}
                      disabled={mutationLocked}
                      aria-disabled={mutationLocked}
                      onClick={() => {
                        if (mutationLocked) return;
                        restoreMenuFocus.current = true;
                        setMenuId(menuId === item.id ? null : item.id);
                      }}
                    >
                      <IconMore size={14} aria-hidden />
                    </TooltipButton>
                  )}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="composer-queued-prompt-edit"
                    disabled={mutationLocked}
                    aria-disabled={mutationLocked}
                    title={actionLabel(t("chat.editQueuedPrompt"))}
                    onClick={() => { closeMenu(false); editQueuedPrompt(item.id); }}
                  >
                    <IconPencil size={14} aria-hidden />
                    {actionLabel(t("chat.editQueuedPrompt"))}
                  </button>
                </AnchoredMenu>
              </div>
            );
          })}
          <div
            className="composer-queued-prompts-drop-end"
            data-testid="queued-prompt-drop-end"
            aria-hidden="true"
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(QUEUE_DRAG_MIME)) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = "move";
            }}
            onDrop={dropAfterLast}
          />
        </div>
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
