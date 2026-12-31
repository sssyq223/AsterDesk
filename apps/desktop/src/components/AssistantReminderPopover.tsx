import { useEffect, useMemo, useRef, useState } from "react";
import { AlarmClock, Bell, BellOff, Check, CircleAlert, Clock, ListFilter, Repeat } from "lucide-react";
import type { AssistantReminder, AssistantReminderCommand, AssistantReminderFrequency, AssistantReminderRecurrence } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useTranslation } from "react-i18next";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import {
  SNOOZE_PRESETS,
  snoozeAssistantReminder,
  useReminderCheckIn,
} from "../lib/assistant-reminder-actions";
import { canManageSeries, useReminderSeriesPolicies } from "../lib/use-reminder-series-policies";
import { ReminderFollowUpActions } from "./ReminderFollowUpActions";
import {
  formatReminderSubtitle,
  groupRemindersForPopover,
  isActiveReminder,
  REMINDER_WEEKDAY_NAMES,
  toLocalDatetimeInput,
  type ReminderPopoverFilter,
} from "../lib/assistant-reminder-format";
import "./assistant-reminder-popover.css";

function ReminderOverlayGuard() {
  useBlockingOverlay();
  return null;
}

function ReminderTileIcon({ row }: { row: AssistantReminder }) {
  if (row.state === "failed") return <CircleAlert size={16} aria-hidden="true" />;
  if (row.state === "cancelled") return <BellOff size={16} aria-hidden="true" />;
  if (row.state === "delivered") return <Check size={16} aria-hidden="true" />;
  if (row.recurrence) return <Repeat size={16} aria-hidden="true" />;
  return <Bell size={16} aria-hidden="true" />;
}

function DeliveredReminderRowActions({
  row,
  disabled,
  onSnooze,
}: {
  row: AssistantReminder;
  disabled: boolean;
  onSnooze: (row: AssistantReminder, delayMs: number) => Promise<void>;
}) {
  const { t: checkInText } = useTranslation();
  const feedback = useReminderCheckIn(row.messageId || row.id, row.text);
  const { checked, count, toggle, checkInDisabled, checkInFailed, retryRead } = feedback;
  const [snoozedLabel, setSnoozedLabel] = useState("");
  const [snoozing, setSnoozing] = useState(false);

  const handleSnooze = async (delayMs: number) => {
    if (disabled || snoozing) return;
    setSnoozing(true);
    try {
      await onSnooze(row, delayMs);
      const timeLabel = new Intl.DateTimeFormat("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(Date.now() + delayMs));
      setSnoozedLabel(`已延后至 ${timeLabel}`);
    } finally {
      setSnoozing(false);
    }
  };

  return (
    <div className="assistant-reminder-popover-item-actions">
      {feedback.allowOrdinarySnooze && SNOOZE_PRESETS.map((preset) => (
        <button
          key={preset.delayMs}
          type="button"
          className="assistant-reminder-popover-action"
          disabled={disabled || snoozing}
          onClick={() => void handleSnooze(preset.delayMs)}
        >
          {preset.label}
        </button>
      ))}
      <button
        type="button"
        className={`assistant-reminder-popover-action${checked ? " is-checked" : ""}`}
        aria-pressed={checked}
        disabled={disabled || checkInDisabled}
        onClick={toggle}
      >
        {retryRead ? checkInText("reminderFeedback.retry") : checked ? (count > 1 ? `✓ 已打卡 · ${count}次` : "✓ 已打卡") : "已完成打卡"}
      </button>
      <ReminderFollowUpActions key={feedback.entry?.messageId} feedback={feedback}
        disabled={disabled || snoozing} className="assistant-reminder-popover-action" />
      {checkInFailed && !retryRead && <span role="alert">{checkInText("reminderFeedback.failed")}</span>}
      {snoozedLabel ? <span className="assistant-reminder-popover-snoozed">{snoozedLabel}</span> : null}
    </div>
  );
}

function SeriesFollowUpActions({ row, series, busy }: {
  row: AssistantReminder;
  series: ReturnType<typeof useReminderSeriesPolicies>;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const disclosure = useRef<HTMLButtonElement>(null);
  const policy = series.policyFor(row);
  const reviewing = !!policy && series.draft === policy;
  const action = { type: "button" as const, className: "assistant-reminder-popover-action", disabled: busy };
  return (
    <div className="assistant-reminder-series">
      {policy?.enabled ? (
        <>
          <span>{t("reminderSeries.active", { timeZone: policy.timeZone })}</span>
          <button {...action} onClick={() => void series.submit(row, policy, false)}>{t("reminderSeries.revoke")}</button>
        </>
      ) : (
        <button {...action} ref={disclosure} disabled={busy || !policy} aria-expanded={reviewing}
          onClick={() => series.review(reviewing ? undefined : policy)}>
          {series.saving === row.id ? t("reminderSeries.saving") : series.loading ? t("reminderSeries.loading") : t("reminderSeries.ask")}
        </button>
      )}
      {!policy && !series.loading && !series.saving && (
        <>
          <span role="status">{t("reminderSeries.unavailable")}</span>
          <button {...action} onClick={series.retry}>{t("common.retry")}</button>
        </>
      )}
      {reviewing && (
        <div className="assistant-reminder-series-review" role="group" aria-label={t("reminderSeries.ask")}>
          <span>{t("reminderSeries.detail", { timeZone: policy.timeZone })}</span>
          <span>{t("reminderSeries.reset")}</span>
          <div className="assistant-reminder-popover-item-actions">
            <button {...action} className="assistant-reminder-popover-btn is-primary"
              onClick={() => void series.submit(row, policy, true)}>{t("reminderSeries.confirm")}</button>
            <button {...action} onClick={() => { series.review(); disclosure.current?.focus(); }}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

type Props = {
  /** Unfiltered snapshot identity; null means the last assistant read failed. */
  policySource?: readonly AssistantReminder[] | null;
  enabled: boolean;
  reminders: AssistantReminder[];
  onChanged: () => Promise<void>;
  variant?: "pill" | "icon";
  alwaysShowTrigger?: boolean;
};

export function AssistantReminderPopover({
  enabled,
  reminders,
  policySource = reminders,
  onChanged,
  variant = "pill",
  alwaysShowTrigger = false,
}: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<ReminderPopoverFilter>("all");
  const [editing, setEditing] = useState<AssistantReminder>();
  const [text, setText] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [frequency, setFrequency] = useState<"" | AssistantReminderFrequency>("");
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [error, setError] = useState("");
  const [editingBusy, setBusy] = useState(false);
  const series = useReminderSeriesPolicies(
    open && enabled && reminders.some(canManageSeries) ? policySource : undefined, onChanged,
  );
  const busy = editingBusy || !!series.saving;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const requestId = useRef(crypto.randomUUID());
  const inflight = useRef(false);

  const activeCount = useMemo(() => reminders.filter(isActiveReminder).length, [reminders]);
  const { t } = useTranslation();
  const hasFailedReminder = useMemo(() => reminders.some(r => r.state === "failed"), [reminders]);
  const groups = useMemo(() => groupRemindersForPopover(reminders, filter), [reminders, filter]);
  const editingPayloadLocked = editing?.deliveryStartedAt !== undefined;

  const resetEdit = () => {
    setEditing(undefined);
    setText("");
    setDueAt("");
    setFrequency("");
    setWeekdays([]);
    setError("");
    requestId.current = crypto.randomUUID();
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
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

  if (!alwaysShowTrigger && activeCount === 0 && !open) return null;

  const toggleWeekday = (day: number) => {
    setWeekdays(prev => (prev.includes(day) ? prev.filter(d => d !== day) : [...prev, day].sort((a, b) => a - b)));
    requestId.current = crypto.randomUUID();
  };

  const buildRecurrence = (): AssistantReminderRecurrence | undefined => {
    if (!frequency) return undefined;
    const prevRule = editing?.recurrence && typeof editing.recurrence === "object" ? editing.recurrence : undefined;
    const sameFreq = prevRule?.frequency === frequency;
    const interval = sameFreq && prevRule?.interval && prevRule.interval > 1 ? prevRule.interval : undefined;
    const monthDays = frequency === "monthly" && sameFreq && prevRule?.monthDays?.length ? prevRule.monthDays : undefined;
    if (frequency === "weekly" && (weekdays.length > 0 || interval)) {
      return { frequency: "weekly", ...(interval ? { interval } : {}), ...(weekdays.length > 0 ? { weekdays } : {}) };
    }
    if (interval || monthDays) {
      return { frequency, ...(interval ? { interval } : {}), ...(monthDays ? { monthDays } : {}) };
    }
    return frequency;
  };

  async function run(input: AssistantReminderCommand) {
    if (busy || inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError("");
    try {
      await api.assistantReminder({ ...input, requestId: requestId.current });
      resetEdit();
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      await onChanged().catch(() => undefined);
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }

  function startEdit(row: AssistantReminder) {
    series.review();
    const rule = row.recurrence ? (typeof row.recurrence === "string" ? { frequency: row.recurrence } : row.recurrence) : undefined;
    setEditing(row);
    setText(row.text);
    setDueAt(toLocalDatetimeInput(row.dueAt));
    setFrequency(rule?.frequency ?? "");
    setWeekdays(rule?.weekdays ?? []);
    requestId.current = crypto.randomUUID();
    setError("");
  }

  function submitEdit() {
    if (!editing) return;
    const time = new Date(dueAt).getTime();
    if (!Number.isFinite(time)) {
      setError("请选择有效时间");
      return;
    }
    const nextRecurrence = buildRecurrence();
    const recurrencePatch = editing.reportTarget ? {} : { recurrence: nextRecurrence ?? null };
    const payloadPatch = editingPayloadLocked ? {} : { text, ...recurrencePatch };
    void run({ action: "update", id: editing.id, revision: editing.revision, dueAt: new Date(time).toISOString(), ...payloadPatch });
  }

  async function handleSnoozeRow(row: AssistantReminder, delayMs: number) {
    setError("");
    try {
      await snoozeAssistantReminder(row.text, delayMs);
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  }

  const filterTitle = filter === "pending" ? "当前：仅看未送达提醒，点击查看全部" : "当前：全部提醒，点击仅看未送达";
  const triggerAriaLabel = activeCount > 0 ? `提醒（${activeCount} 条待提醒）` : "提醒";

  return (
    <div ref={containerRef} className="assistant-reminder-popover-wrap">
      {open && <ReminderOverlayGuard />}
      <button
        ref={triggerRef}
        type="button"
        className={variant === "icon" ? "assistant-topbar-icon-btn" : "assistant-reminder-trigger"}
        data-open={open ? "true" : "false"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerAriaLabel}
        title={triggerAriaLabel}
        onClick={() => setOpen(prev => !prev)}
      >
        {variant === "icon" ? (
          <>
            <AlarmClock size={16} aria-hidden="true" />
            {hasFailedReminder ? (
              <span className="assistant-topbar-icon-dot is-warning" aria-hidden="true" />
            ) : null}
          </>
        ) : (
          <>
            <Bell size={14} aria-hidden="true" />
            <span>提醒 {activeCount}</span>
          </>
        )}
      </button>

      {open && (
        <section className="assistant-reminder-popover" role="dialog" aria-label="提醒">
          <header className="assistant-reminder-popover-header">
            <h2 className="assistant-reminder-popover-title">提醒</h2>
            <button
              type="button"
              className="assistant-reminder-filter-btn"
              data-active={filter === "pending" ? "true" : "false"}
              aria-pressed={filter === "pending"}
              aria-label={filterTitle}
              title={filterTitle}
              onClick={() => setFilter(prev => (prev === "all" ? "pending" : "all"))}
            >
              <ListFilter size={16} aria-hidden="true" />
            </button>
          </header>

          {series.failure && (
            <p role="alert" className="assistant-reminder-popover-error">
              {series.failure === "conflict" ? t("reminderSeries.conflict") : t("reminderSeries.failed")}
            </p>
          )}
          {error && (
            <p role="alert" className="assistant-reminder-popover-error">
              {error}
            </p>
          )}

          <div className="assistant-reminder-popover-body">
            {groups.length === 0 && (
              <p className="assistant-reminder-popover-empty">
                {filter === "pending" ? "暂无待提醒事项。" : "暂无提醒，直接对助手说即可登记。"}
              </p>
            )}
            {groups.map(group => (
              <div key={group.key} className="assistant-reminder-popover-group">
                <div className="assistant-reminder-popover-group-label">{group.label}</div>
                <div className="assistant-reminder-popover-items">
                  {group.items.map(row => {
                    const isEditing = editing?.id === row.id;
                    const active = isActiveReminder(row);
                    return (
                      <article key={row.id} className="assistant-reminder-popover-item" data-state={row.state}>
                        <div className="assistant-reminder-popover-item-row">
                          <div className="assistant-reminder-popover-tile" data-state={row.state}>
                            <ReminderTileIcon row={row} />
                          </div>
                          <div className="assistant-reminder-popover-item-content">
                            <div className="assistant-reminder-popover-item-head">
                              <strong className="assistant-reminder-popover-item-title">
                                {row.reportTarget ? "进展汇报：" : ""}
                                {row.text}
                              </strong>
                              {active && <Clock size={13} className="assistant-reminder-popover-clock" aria-hidden="true" />}
                            </div>
                            <p className="assistant-reminder-popover-item-sub">
                              {formatReminderSubtitle(row)}
                            </p>
                            {enabled && row.state === "failed" && (
                              <div className="assistant-reminder-popover-item-actions">
                                {!row.reportTarget && <button type="button" className="assistant-reminder-popover-action" disabled={busy} title={t("assistantPanel.reminderRetryHint")} onClick={() => void run({ action: "update", id: row.id, revision: row.revision, dueAt: new Date(Date.now() + 1000).toISOString() })}>{t("common.retry")}</button>}
                                <button type="button" className="assistant-reminder-popover-action is-danger" disabled={busy} onClick={() => void run({ action: "cancel", id: row.id, revision: row.revision })}>{t("common.cancel")}</button>
                              </div>
                            )}
                            {enabled && row.state === "scheduled" && !isEditing && (
                              <div className="assistant-reminder-popover-item-actions">
                                <button
                                  type="button"
                                  className="assistant-reminder-popover-action"
                                  disabled={busy}
                                  onClick={() => startEdit(row)}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="assistant-reminder-popover-action is-danger"
                                  disabled={busy}
                                  onClick={() => void run({ action: "cancel", id: row.id, revision: row.revision })}
                                >
                                  取消提醒
                                </button>
                              </div>
                            )}
                            {enabled && !isEditing && canManageSeries(row) && (
                              <SeriesFollowUpActions row={row} series={series} busy={busy} />
                            )}
                            {enabled && row.state === "delivered" && !row.reportTarget && (
                              <DeliveredReminderRowActions row={row} disabled={busy} onSnooze={handleSnoozeRow} />
                            )}
                          </div>
                        </div>

                        {isEditing && (
                          <fieldset disabled={busy} className="assistant-reminder-popover-edit">
                            {series.policyFor(row)?.enabled && <p className="assistant-hint">{t("reminderSeries.reset")}</p>}
                            {editingPayloadLocked && <p className="assistant-hint">{t("assistantPanel.reminderPayloadLockedHint")}</p>}
                            <label className="assistant-reminder-popover-field">
                              <span>提醒内容</span>
                              <input
                                aria-label="提醒内容"
                                maxLength={2000}
                                readOnly={editingPayloadLocked}
                                value={text}
                                onChange={e => {
                                  setText(e.target.value);
                                  requestId.current = crypto.randomUUID();
                                }}
                              />
                            </label>
                            <label className="assistant-reminder-popover-field">
                              <span>提醒时间</span>
                              <input
                                aria-label="提醒时间"
                                type="datetime-local"
                                step="1"
                                value={dueAt}
                                onChange={e => {
                                  setDueAt(e.target.value);
                                  requestId.current = crypto.randomUUID();
                                }}
                              />
                            </label>
                            {!editing.reportTarget && (
                              <label className="assistant-reminder-popover-field">
                                <span>重复周期</span>
                                <select
                                  aria-label="重复周期"
                                  disabled={editingPayloadLocked}
                                  value={frequency}
                                  onChange={e => {
                                    setFrequency(e.target.value as "" | AssistantReminderFrequency);
                                    if (e.target.value !== "weekly") setWeekdays([]);
                                    requestId.current = crypto.randomUUID();
                                  }}
                                >
                                  <option value="">不重复（一次性）</option>
                                  <option value="daily">每天</option>
                                  <option value="weekly">每周（可选星期）</option>
                                  <option value="monthly">每月</option>
                                </select>
                              </label>
                            )}
                            {!editing.reportTarget && frequency === "weekly" && (
                              <div className="assistant-reminder-popover-field" role="group" aria-label="重复星期">
                                <span>重复星期</span>
                                <div className="assistant-reminder-popover-weekdays">
                                  {REMINDER_WEEKDAY_NAMES.map((name, idx) => {
                                    const day = idx + 1;
                                    const checked = weekdays.includes(day);
                                    return (
                                      <label key={day} className="assistant-reminder-popover-weekday">
                                        <input type="checkbox" disabled={editingPayloadLocked} checked={checked} onChange={() => toggleWeekday(day)} />
                                        周{name}
                                      </label>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                            <div className="assistant-reminder-popover-edit-actions">
                              <button
                                type="button"
                                className="assistant-reminder-popover-btn is-primary"
                                disabled={!text.trim() || !dueAt || busy}
                                onClick={submitEdit}
                              >
                                保存
                              </button>
                              <button type="button" className="assistant-reminder-popover-btn" onClick={resetEdit}>
                                取消
                              </button>
                            </div>
                          </fieldset>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
