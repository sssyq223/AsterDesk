import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AssistantReminder } from "@asterdesk/shared";
import { matchesReminderDelivery, useGoalCheckIns } from "../lib/assistant-reminder-actions";

type Goal = { anchor: AssistantReminder; deliveries: AssistantReminder[] };

/** Series IDs are owner-scoped. Never infer membership from titles or repeat rules. */
export function reminderGoals(rows: readonly AssistantReminder[]) {
  const grouped = new Map<string, AssistantReminder[]>();
  for (const row of rows) {
    if (!row.seriesId || row.reportTarget) continue;
    const key = JSON.stringify([row.sourceSessionId, row.seriesId]);
    const group = grouped.get(key) ?? [];
    group.push(row);
    grouped.set(key, group);
  }
  const goals = new Map<AssistantReminder, Goal>();
  for (const group of grouped.values()) {
    const scheduled = group.filter(row => row.state === "scheduled").sort((a, b) => a.dueAt - b.dueAt);
    const active = group.filter(row => row.state !== "delivered" && row.state !== "cancelled");
    // A retained failed predecessor must not hide an existing scheduled successor.
    const anchor = scheduled[0] ?? active.sort((a, b) => a.dueAt - b.dueAt)[0] ?? group.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const deliveries = group.filter(row => row.state === "delivered")
      .sort((a, b) => (b.deliveredAt ?? b.dueAt) - (a.deliveredAt ?? a.dueAt));
    goals.set(anchor, { anchor, deliveries });
  }
  return goals;
}

export function GoalSummary({ goal }: { goal: Goal }) {
  const { t } = useTranslation();
  const { entries, loaded, unavailable, refresh } = useGoalCheckIns();
  const { anchor, deliveries } = goal;
  const stats = { done: 0, skipped: 0, pending: 0 };
  const seen = new Set<string>();
  let current: keyof typeof stats | undefined;
  for (const row of deliveries) {
    const entry = entries.get(row.messageId);
    if (!entry || seen.has(row.messageId) || !matchesReminderDelivery(row.messageId, row.text, "", entry)) continue;
    seen.add(row.messageId);
    const state = entry.checked ? "done" : entry.skipped ? "skipped" : "pending";
    stats[state]++;
    if (row === deliveries[0]) current = state;
  }
  return (
    <div className="assistant-reminder-goal-summary">
      {(anchor.state === "failed" || anchor.state === "cancelled" || anchor.state === "delivering") && (
        <span>{t(`reminderEditor.${anchor.state}`)}</span>
      )}
      {unavailable ? <button className="assistant-reminder-popover-action" type="button" onClick={() => void refresh()}>
        {t("reminderFeedback.retry")}
      </button> : !loaded ? <span role="status">{t("reminderGoal.loading")}</span> : <>
        <strong>{t("reminderGoal.current", { status: current ? t(`reminderGoal.${current}`) : t("reminderGoal.unknown") })}</strong>
        <span>{t("reminderGoal.stats", stats)}</span>
      </>}
      <span>{anchor.state === "scheduled" ? t("reminderGoal.next", { time: new Date(anchor.dueAt).toLocaleString() }) : t("reminderGoal.noNext")}</span>
    </div>
  );
}

export function StopReminderSeries({ row, busy, onConfirm }: {
  row: AssistantReminder;
  busy: boolean;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<AssistantReminder>();
  const open = review === row;
  const action = { type: "button" as const, className: "assistant-reminder-popover-action", disabled: busy };
  return <>
    <button {...action} className="assistant-reminder-popover-action is-danger" ref={trigger}
      aria-expanded={open} onClick={() => setReview(open ? undefined : row)}>{t("reminderGoal.stop")}</button>
    {open && <div role="group" aria-label={t("reminderGoal.stop")} className="assistant-reminder-series-review">
      <strong>{t("reminderGoal.warning")}</strong>
      <button {...action} onClick={() => { setReview(undefined); trigger.current?.focus(); }}>{t("common.cancel")}</button>
      <button {...action} className="assistant-reminder-popover-action is-danger"
        onClick={() => { setReview(undefined); onConfirm(); }}>{t("reminderGoal.confirm")}</button>
    </div>}
  </>;
}
