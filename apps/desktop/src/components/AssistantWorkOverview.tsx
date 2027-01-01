import { useAssistantDrawerDismiss } from "./use-assistant-drawer";
import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, CircleHelp, Clock, Layers, LoaderCircle, MessageSquare, PauseCircle, Repeat, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AssistantControlInput, AssistantTaskView, SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { formatRecurrenceLabel } from "../lib/assistant-reminder-format";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { scheduleBoundedCollaborationRead } from "../lib/assistant-work-links";

function toLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function parseLocalDateTimeInput(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}
function formatScheduledTimeLabel(ms: number, nowMs = Date.now()): string {
  const d = new Date(ms), now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayStart = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const diffDays = Math.round((dayStart(d) - dayStart(now)) / 86_400_000);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `明天 ${hm}`;
  if (diffDays === 2) return `后天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}
import {
  buildAssistantWorkOverview,
  createAssistantFollowUpPrefill,
  formatWorkElapsed,
  parseTimestampMs,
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
  scheduledTasks = [],
  onTaskControl,
  variant = "pill",
  alwaysShowTrigger = false,
  hideFinished = false,
}: {
  sessionId: string;
  onNavigate?: () => void;
  onOpenPanel?: () => void;
  scheduledTasks?: readonly AssistantTaskView[];
  onTaskControl?: (input: AssistantControlInput) => Promise<void>;
  variant?: "pill" | "icon";
  alwaysShowTrigger?: boolean;
  hideFinished?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<"current" | "running" | "waiting" | "finished">("current");
  const [limit, setLimit] = useState(12);
  const [summaries, setSummaries] = useState<Record<string, SessionCollaborationSummary>>({});
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [rescheduleId, setRescheduleId] = useState<string | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState("");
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
    if (!open) { setLimit(12); setFilter("current"); return; }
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

  useAssistantDrawerDismiss(open, variant, containerRef, triggerRef, setOpen);

  const visibleItems = hideFinished
    ? overview.items.filter(
        (item) => item.state !== "returned" && item.state !== "cancelled" && item.state !== "unknown",
      )
    : overview.items;

  if (!alwaysShowTrigger && visibleItems.length === 0 && scheduledTasks.length === 0 && !open) return null;

  const rows = filter === "finished" ? overview.items.filter(item => !item.isActive)
    : filter === "waiting" ? visibleItems.filter(item => item.state === "waiting_permission")
    : filter === "running" ? visibleItems.filter(item => item.isActive && item.state !== "waiting_permission")
    : visibleItems;
  const appointments = filter === "waiting" ? scheduledTasks.filter(task => task.state === "needs_confirmation")
    : filter === "current" ? scheduledTasks : [];
  const settledItems = rows.filter((item) => !item.isActive);
  const missedScheduledCount = scheduledTasks.filter((task) => task.state === "needs_confirmation").length;
  const pendingScheduledCount = scheduledTasks.length;
  const totalBadgeAlerts = overview.waitingPermission + missedScheduledCount;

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
          : pendingScheduledCount > 0
            ? `已预约 ${pendingScheduledCount} 项定时派工`
            : t("sessionCollaboration.overviewTriggerRecent", { count: visibleItems.length });

  const triggerTone =
    totalBadgeAlerts > 0 ? "warning" : overview.running > 0 || pendingScheduledCount > 0 ? "active" : "idle";

  const handleScheduledAction = async (input: AssistantControlInput) => {
    if (!onTaskControl || busyTaskId) return;
    setActionError("");
    setBusyTaskId(input.id);
    try {
      await onTaskControl(input);
      if (input.action === "reschedule") setRescheduleId(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyTaskId(null);
    }
  };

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

  const mountedRef = useRef(true);
  const activeOwnerRef = useRef(sessionId);
  activeOwnerRef.current = sessionId;
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const handleStop = (item: AssistantWorkOverviewItem) => {
    if (stoppingIds[item.sessionId]) return;
    const ownerAtCall = sessionId;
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
            if (!mountedRef.current || activeOwnerRef.current !== ownerAtCall) return;
            setSummaries((prev) => ({ ...prev, [item.messageId]: summary }));
          })
          .catch(() => {}),
      )
      .catch(() => {
        if (!mountedRef.current || activeOwnerRef.current !== ownerAtCall) return;
        setActionError(t("sessionCollaboration.overviewStopFailed"));
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setStoppingIds((prev) => ({ ...prev, [item.sessionId]: false }));
      });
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
      const ts = parseTimestampMs(message.createdAt);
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
          ? (visibleItems.length + scheduledTasks.length > 0 ? `${t("sessionCollaboration.overviewTitle")}（${triggerLabel}）` : t("sessionCollaboration.overviewTitle"))
          : undefined}
        title={variant === "icon" ? (visibleItems.length + scheduledTasks.length > 0 ? triggerLabel : t("sessionCollaboration.overviewTitle")) : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        {variant === "icon" ? (
          <>
            <Layers size={16} aria-hidden="true" />
            {totalBadgeAlerts > 0 ? (
              <span className="assistant-topbar-icon-badge is-warning" aria-hidden="true">
                {totalBadgeAlerts > 9 ? "9+" : totalBadgeAlerts}
              </span>
            ) : overview.running > 0 ? (
              <span className="assistant-topbar-icon-badge" aria-hidden="true">{overview.running > 9 ? "9+" : overview.running}</span>
            ) : pendingScheduledCount > 0 ? (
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
              <span className="assistant-work-overview-count">{rows.length + appointments.length}</span>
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

          {variant === "icon" && <div className="assistant-work-filters">
            {(["current", "running", "waiting", "finished"] as const).map(id =>
              <button key={id} type="button" aria-pressed={filter === id} disabled={busyTaskId !== null || !!rescheduleId}
                onClick={() => setFilter(id)}>{t(`assistantPreferences.${id}`)}</button>)}
          </div>}
          <div className="assistant-work-overview-list">
            {appointments.length > 0 && (
              <div className="assistant-work-overview-scheduled-section">
                <div className="assistant-work-overview-section-label">已预约定时派工 ({appointments.length})</div>
                {appointments.map((task) => {
                  const missed = task.state === "needs_confirmation";
                  const rowBusy = busyTaskId === task.id;
                  const editing = rescheduleId === task.id;
                  const modelPart = task.initialSessionId
                    ? "复用会话"
                    : task.modelKey
                      ? task.modelKey.split("/").slice(1).join("/")
                      : "继承模型";
                  const recurrencePart = task.recurrence ? formatRecurrenceLabel(task.recurrence) : undefined;
                  const metaLine = [
                    !task.projectPath ? "日常（无项目）" : undefined,
                    modelPart,
                    !task.initialSessionId && task.thinkingLevel ? `思考 ${task.thinkingLevel}` : undefined,
                    task.permissionCeiling,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const scheduleStatusLabel = missed
                    ? "已错过 · 待确认"
                    : task.startAt
                      ? [recurrencePart, formatScheduledTimeLabel(task.startAt, clockNow || Date.now())].filter(Boolean).join(" · ")
                      : recurrencePart || "已预约";
                  return (
                    <article
                      key={task.id}
                      className="assistant-work-overview-row"
                      data-state={missed ? "waiting_permission" : "queued"}
                    >
                      <div className="assistant-work-overview-row-top">
                        <span className="assistant-work-overview-row-title">
                          {missed
                            ? <CircleAlert size={14} aria-hidden="true" />
                            : task.recurrence
                              ? <Repeat size={14} aria-hidden="true" />
                              : <Clock size={14} aria-hidden="true" />}
                          <span>{task.title}</span>
                        </span>
                        <span className="assistant-work-overview-status">
                          {scheduleStatusLabel}
                        </span>
                      </div>
                      <div className="assistant-work-overview-row-bottom">
                        <span className="assistant-work-overview-meta" title={metaLine}>{metaLine}</span>
                        {onTaskControl && (
                          <div className="assistant-work-overview-row-actions">
                            <button
                              type="button"
                              className={`assistant-work-overview-action${missed ? " is-accent" : ""}`}
                              disabled={rowBusy}
                              onClick={() => void handleScheduledAction({ id: task.id, action: "run_now" })}
                            >
                              立即派工
                            </button>
                            <button
                              type="button"
                              className="assistant-work-overview-action"
                              disabled={rowBusy}
                              onClick={() => {
                                if (editing) {
                                  setRescheduleId(null);
                                } else {
                                  setRescheduleId(task.id);
                                  setRescheduleValue(toLocalDateTimeInput(
                                    task.startAt && task.startAt > Date.now()
                                      ? task.startAt
                                      : Date.now() + 60 * 60_000,
                                  ));
                                }
                              }}
                            >
                              改期
                            </button>
                            <button
                              type="button"
                              className="assistant-work-overview-action"
                              disabled={rowBusy}
                              onClick={() => void handleScheduledAction({ id: task.id, action: "cancel" })}
                            >
                              取消
                            </button>
                          </div>
                        )}
                      </div>
                      {editing && onTaskControl && (
                        <div className="assistant-work-overview-reschedule">
                          <input
                            type="datetime-local"
                            aria-label="修改定时派工时间"
                            value={rescheduleValue}
                            disabled={rowBusy}
                            onChange={(event) => setRescheduleValue(event.target.value)}
                          />
                          <button
                            type="button"
                            className="assistant-work-overview-action is-accent"
                            disabled={rowBusy}
                            onClick={() => {
                              const nextStart = parseLocalDateTimeInput(rescheduleValue);
                              if (!nextStart || nextStart <= Date.now()) {
                                setActionError("请选择未来的时间点");
                                return;
                              }
                              void handleScheduledAction({ id: task.id, action: "reschedule", startAt: nextStart });
                            }}
                          >
                            保存
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
            {rows.length === 0 && appointments.length === 0 ? (
              <p className="assistant-work-overview-empty">{t("assistantPreferences.empty")}</p>
            ) : null}
            {rows.map((item) => {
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
            {(!hideFinished || filter === "finished") && overview.total > limit && <button type="button" className="assistant-work-overview-link-btn"
              onClick={() => setLimit(value => value + 12)}>
              {t("nav.loadMoreCount", { count: Math.min(12, overview.total - limit) })}
            </button>}
          </div>
        </section>
      )}
    </div>
  );
}
