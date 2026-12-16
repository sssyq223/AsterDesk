import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, CircleHelp, Layers, LoaderCircle, MessageSquare, PauseCircle, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { scheduleBoundedCollaborationRead } from "../lib/assistant-work-links";
import {
  buildAssistantWorkOverview,
  createAssistantFollowUpPrefill,
  formatWorkElapsed,
  readDismissedOverviewIds,
  readOverviewClearedBefore,
  subscribeAssistantWorkOverviewPrefs,
  writeDismissedOverviewIds,
  writeOverviewClearedBefore,
  type AssistantWorkOverviewItem,
  type AssistantWorkOverviewState,
} from "../lib/assistant-work-overview";
import { useAppStore } from "../stores/app-store";
import "./assistant-work-overview.css";

const STATE_LABEL_KEYS: Record<AssistantWorkOverviewState, string> = {
  waiting_permission: "sessionCollaboration.statusPermission",
  running: "sessionCollaboration.statusRunning",
  queued: "sessionCollaboration.statusQueued",
  retrying: "sessionCollaboration.statusRetrying",
  returned: "sessionCollaboration.statusReturned",
  paused: "sessionCollaboration.statusPaused",
  failed: "sessionCollaboration.statusFailed",
  cancelled: "sessionCollaboration.statusCancelled",
  interrupted: "sessionCollaboration.statusInterrupted",
  unknown: "sessionCollaboration.statusReceiptUnknown",
};

function OverviewOverlayGuard() {
  useBlockingOverlay();
  return null;
}

function StatusIcon({ state }: { state: AssistantWorkOverviewState }) {
  const active = state === "running" || state === "queued" || state === "retrying";
  if (state === "paused") return <PauseCircle size={14} aria-hidden="true" />;
  if (state === "returned") return <MessageSquare size={14} aria-hidden="true" />;
  if (active) return <LoaderCircle size={14} className="assistant-work-spinner" aria-hidden="true" />;
  if (state === "unknown") return <CircleHelp size={14} aria-hidden="true" />;
  return <CircleAlert size={14} aria-hidden="true" />;
}

export function AssistantWorkOverview({
  sessionId,
  onNavigate,
  onOpenPanel,
  variant = "pill",
  alwaysShowTrigger = false,
}: {
  sessionId: string;
  onNavigate?: () => void;
  onOpenPanel?: () => void;
  variant?: "pill" | "icon";
  alwaysShowTrigger?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(12);
  const [summaries, setSummaries] = useState<Record<string, SessionCollaborationSummary>>({});
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});
  const [dismissedIds, setDismissedIds] = useState<string[]>(() => readDismissedOverviewIds(sessionId));
  const [clearedBefore, setClearedBefore] = useState<number | undefined>(() => readOverviewClearedBefore(sessionId));
  const [actionError, setActionError] = useState("");
  const [clockNow, setClockNow] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const messages = useAppStore((s) =>
    s.activeSessionId === sessionId ? s.messages : s.retainedTranscripts[sessionId],
  );
  const sessions = useAppStore((s) => s.sessions);
  const runningSessions = useAppStore((s) => s.runningSessions);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);

  const overview = useMemo(
    () =>
      buildAssistantWorkOverview({
        messages,
        sessions,
        runningSessions,
        pendingPermissions,
        summaries,
        dismissedMessageIds: dismissedIds,
        maxItems: limit,
        clearedBefore,
      }),
    [messages, sessions, runningSessions, pendingPermissions, summaries, dismissedIds, clearedBefore, limit],
  );

  const itemsRef = useRef<AssistantWorkOverviewItem[]>(overview.items);
  itemsRef.current = overview.items;

  useEffect(() => {
    setOpen(false);
    setSummaries({});
    setDismissedIds(readDismissedOverviewIds(sessionId));
    setClearedBefore(readOverviewClearedBefore(sessionId));
    setActionError("");
    return subscribeAssistantWorkOverviewPrefs(() => {
      setDismissedIds(readDismissedOverviewIds(sessionId));
      setClearedBefore(readOverviewClearedBefore(sessionId));
    });
  }, [sessionId]);

  useEffect(() => {
    if (!open) { setLimit(12); return; }
    let disposed = false;

    const refresh = (onlyActive: boolean) => {
      if (disposed || document.visibilityState === "hidden") return;
      const targets = itemsRef.current.filter(
        (item) => item.sessionExists && (!onlyActive || item.isActive || item.state === "unknown"),
      );
      for (const item of targets) {
        void scheduleBoundedCollaborationRead(() =>
          api.getSessionCollaboration(item.sessionId, item.messageId),
        )
          .then((summary) => {
            if (disposed) return;
            setSummaries((prev) => ({ ...prev, [item.messageId]: summary }));
          })
          .catch(() => {
            /* Keep live store state if an individual receipt is unavailable. */
          });
      }
    };

    refresh(false);
    setClockNow(Date.now());
    const timer = setInterval(() => refresh(true), 4_000);
    const clock = setInterval(() => setClockNow(Date.now()), 1_000);
    return () => {
      disposed = true;
      clearInterval(timer);
      clearInterval(clock);
    };
  }, [open, sessionId, limit]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  if (!alwaysShowTrigger && overview.total === 0 && !open) return null;

  const settledItems = overview.items.filter((item) => !item.isActive);

  const triggerLabel =
    overview.waitingPermission > 0 && overview.running > 0
      ? t("sessionCollaboration.overviewTriggerApproval", {
          approval: overview.waitingPermission,
          running: overview.running,
        })
      : overview.waitingPermission > 0
        ? t("sessionCollaboration.overviewTriggerApprovalOnly", {
            count: overview.waitingPermission,
          })
        : overview.running > 0
          ? t("sessionCollaboration.overviewTriggerRunning", { count: overview.running })
          : t("sessionCollaboration.overviewTriggerRecent", { count: overview.total });

  const triggerTone =
    overview.waitingPermission > 0 ? "warning" : overview.running > 0 ? "active" : "idle";

  const handleOpenSession = (targetSessionId: string) => {
    setActionError("");
    void useAppStore
      .getState()
      .selectSession(targetSessionId)
      .then(() => {
        useAppStore.getState().setPage("chat");
          onNavigate?.();
        setOpen(false);
      })
      .catch(() => setActionError(t("sessionCollaboration.overviewOpenFailed")));
  };

  const handleStop = (item: AssistantWorkOverviewItem) => {
    if (stoppingIds[item.sessionId]) return;
    setActionError("");
    setStoppingIds((prev) => ({ ...prev, [item.sessionId]: true }));
    void useAppStore
      .getState()
      .abortSession(item.sessionId)
      .then(() =>
        scheduleBoundedCollaborationRead(() =>
          api.getSessionCollaboration(item.sessionId, item.messageId),
        )
          .then((summary) => {
            setSummaries((prev) => ({ ...prev, [item.messageId]: summary }));
          })
          .catch(() => {}),
      )
      .catch(() => setActionError(t("sessionCollaboration.overviewStopFailed")))
      .finally(() =>
        setStoppingIds((prev) => ({ ...prev, [item.sessionId]: false })),
      );
  };

  const handleFollowUp = (item: AssistantWorkOverviewItem) => {
    useAppStore.setState({
      composerPrefill: createAssistantFollowUpPrefill(
        sessionId,
        t("sessionCollaboration.followUpDraft", { name: item.title }),
      ),
    });
    setOpen(false);
  };

  const handleDismiss = (messageIds: readonly string[]) => {
    if (!messageIds.length) return;
    setDismissedIds((prev) => writeDismissedOverviewIds(sessionId, [...prev, ...messageIds]));
  };

  const handleClearAllSettled = () => {
    const ids = overview.settledMessageIds;
    if (ids.length) {
      setDismissedIds((prev) => writeDismissedOverviewIds(sessionId, [...prev, ...ids]));
    }
    const latestMessageMs = (messages ?? []).reduce((max, message) => {
      const ts = Date.parse(message.createdAt ?? "");
      return Number.isFinite(ts) && ts > max ? ts : max;
    }, Date.now());
    setClearedBefore(writeOverviewClearedBefore(sessionId, latestMessageMs));
  };

  return (
    <div ref={containerRef} className="assistant-work-overview">
      {open && <OverviewOverlayGuard />}
      <button
        ref={triggerRef}
        type="button"
        className={variant === "icon" ? "assistant-topbar-icon-btn" : "assistant-work-overview-trigger"}
        data-tone={triggerTone}
        data-open={open ? "true" : "false"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={variant === "icon"
          ? (overview.total > 0 ? `${t("sessionCollaboration.overviewTitle")}（${triggerLabel}）` : t("sessionCollaboration.overviewTitle"))
          : undefined}
        title={variant === "icon" ? (overview.total > 0 ? triggerLabel : t("sessionCollaboration.overviewTitle")) : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        {variant === "icon" ? (
          <>
            {overview.waitingPermission > 0 ? (
              <CircleAlert size={16} aria-hidden="true" />
            ) : (
              <Layers size={16} aria-hidden="true" />
            )}
            {overview.waitingPermission > 0 ? (
              <span className="assistant-topbar-icon-badge is-warning" aria-hidden="true">
                {overview.waitingPermission > 9 ? "9+" : overview.waitingPermission}
              </span>
            ) : overview.running > 0 ? (
              <span className="assistant-topbar-icon-dot" aria-hidden="true" />
            ) : null}
          </>
        ) : (
          <>
            {overview.waitingPermission > 0 ? (
              <CircleAlert size={14} aria-hidden="true" />
            ) : overview.running > 0 ? (
              <span className="assistant-work-overview-dot" aria-hidden="true" />
            ) : (
              <Layers size={14} aria-hidden="true" />
            )}
            <span>{triggerLabel}</span>
          </>
        )}
      </button>

      {open && (
        <section
          className="assistant-work-overview-popover"
          role="dialog"
          aria-label={t("sessionCollaboration.overviewTitle")}
        >
          <header className="assistant-work-overview-header">
            <div className="assistant-work-overview-heading">
              <strong>{t("sessionCollaboration.overviewTitle")}</strong>
              <span className="assistant-work-overview-count">{overview.total}</span>
            </div>
            <div className="assistant-work-overview-header-actions">
              {settledItems.length > 0 && (
                <button
                  type="button"
                  className="assistant-work-overview-link-btn"
                  onClick={handleClearAllSettled}
                >
                  {t("sessionCollaboration.overviewClearSettled")}
                </button>
              )}
              {onOpenPanel && (
                <button
                  type="button"
                  className="assistant-work-overview-link-btn"
                  onClick={() => {
                    setOpen(false);
                    onOpenPanel();
                  }}
                >
                  {t("sessionCollaboration.overviewManageTasks")}
                </button>
              )}
              <button
                type="button"
                className="assistant-work-overview-close"
                aria-label={t("common.close")}
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </header>

          {actionError && (
            <p role="alert" className="assistant-work-overview-error">
              {actionError}
            </p>
          )}

          <div className="assistant-work-overview-list">
            {overview.items.length === 0 ? (
              <p className="assistant-work-overview-empty">暂无进行中或近期派工记录。</p>
            ) : null}
            {overview.items.map((item) => {
              const stopping = Boolean(stoppingIds[item.sessionId]);
              const taskSummary = summaries[item.messageId];
              const createdMs = taskSummary?.currentTask?.messageId === item.messageId
                ? Date.parse(taskSummary.currentTask.createdAt)
                : Number.NaN;
              const elapsedMs = item.isActive && Number.isFinite(createdMs) && clockNow > createdMs
                ? clockNow - createdMs
                : 0;
              const stateLabel = elapsedMs >= 5_000
                ? `${t(STATE_LABEL_KEYS[item.state])} · ${formatWorkElapsed(elapsedMs)}`
                : t(STATE_LABEL_KEYS[item.state]);
              const metaLine = [
                item.projectLabel ?? t("sessionCollaboration.overviewNonProject"),
                item.modelLabel,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <article
                  key={item.messageId}
                  className="assistant-work-overview-row"
                  data-state={item.state}
                >
                  <div className="assistant-work-overview-row-top">
                    <button
                      type="button"
                      className="assistant-work-overview-row-title"
                      disabled={!item.sessionExists}
                      title={item.title}
                      onClick={() => handleOpenSession(item.sessionId)}
                    >
                      <StatusIcon state={item.state} />
                      <span>{item.title}</span>
                    </button>
                    <span className="assistant-work-overview-status">{stateLabel}</span>
                  </div>
                  <div className="assistant-work-overview-row-bottom">
                    <span className="assistant-work-overview-meta" title={metaLine}>
                      {metaLine}
                    </span>
                    <div className="assistant-work-overview-row-actions">
                      {item.sessionExists && (
                        <button
                          type="button"
                          className={
                            item.state === "waiting_permission"
                              ? "assistant-work-overview-action is-accent"
                              : "assistant-work-overview-action"
                          }
                          onClick={() => handleOpenSession(item.sessionId)}
                        >
                          {t("sessionCollaboration.overviewOpenSession")}
                        </button>
                      )}
                      {item.isActive && item.sessionExists && (
                        <button
                          type="button"
                          className="assistant-work-overview-action"
                          disabled={stopping}
                          aria-label={t("sessionCollaboration.stopWorkAria", { name: item.title })}
                          onClick={() => handleStop(item)}
                        >
                          {stopping
                            ? t("sessionCollaboration.stoppingWork")
                            : t("sessionCollaboration.stopWork")}
                        </button>
                      )}
                      {item.sessionExists && (
                        <button
                          type="button"
                          className="assistant-work-overview-action"
                          aria-label={t("sessionCollaboration.followUpWorkAria", { name: item.title })}
                          onClick={() => handleFollowUp(item)}
                        >
                          {t("sessionCollaboration.followUpWork")}
                        </button>
                      )}
                      {!item.isActive && (
                        <button
                          type="button"
                          className="assistant-work-overview-dismiss"
                          aria-label={t("sessionCollaboration.overviewDismissAria", { name: item.title })}
                          title={t("sessionCollaboration.overviewDismiss")}
                          onClick={() => handleDismiss([item.messageId])}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
            {overview.total > limit && <button type="button" className="assistant-work-overview-link-btn"
              onClick={() => setLimit(value => value + 12)}>
              {t("nav.loadMoreCount", { count: Math.min(12, overview.total - limit) })}
            </button>}
          </div>
        </section>
      )}
    </div>
  );
}
