import { useEffect, useRef, useState } from "react";
import type { AssistantReminder, AssistantReminderCommand, AssistantReminderFrequency, AssistantReminderRecurrence } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useTranslation } from "react-i18next";
import {
  formatRecurrenceLabel,
  formatReminderStateLabel,
  REMINDER_WEEKDAY_NAMES,
  toLocalDatetimeInput,
} from "../lib/assistant-reminder-format";
import { Button } from "./ui";
import { StopReminderSeries } from "./ReminderGoals";

type Props = { enabled: boolean; reminders: AssistantReminder[]; onChanged: () => Promise<void> };
export function AssistantRemindersPanel({ enabled, reminders, onChanged }: Props) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState(false);
  const [text, setText] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [frequency, setFrequency] = useState<"" | AssistantReminderFrequency>("");
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [editing, setEditing] = useState<AssistantReminder>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef(crypto.randomUUID());
  const inflight = useRef(false);
  const editingPayloadLocked = editing?.deliveryStartedAt !== undefined;
  const reset = () => {
    setCreating(false); setEditing(undefined); setText(""); setDueAt(""); setFrequency(""); setWeekdays([]); setError("");
    requestId.current = crypto.randomUUID();
  };
  useEffect(() => {
    if (!editing) return;
    const latest = reminders.find(r => r.id === editing.id);
    if (!latest || (latest.state !== "scheduled" && latest.state !== "failed")) {
      setEditing(undefined);
    } else if (latest.revision !== editing.revision) {
      setEditing(latest);
    }
  }, [reminders, editing]);
  const toggleWeekday = (day: number) => {
    setWeekdays(prev => prev.includes(day) ? prev.filter(d => d !== day) : [...prev, day].sort((a, b) => a - b));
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
    if (inflight.current) return;
    inflight.current = true; setBusy(true); setError("");
    try {
      await api.assistantReminder({ ...input, requestId: requestId.current });
      reset();
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      // A stale edit must not overwrite a newer row; refresh without discarding the draft.
      await onChanged().catch(() => undefined);
    } finally { inflight.current = false; setBusy(false); }
  }
  function submitCreate() {
    const time = new Date(dueAt).getTime();
    if (!text.trim()) { setError("请输入提醒内容"); return; }
    if (!Number.isFinite(time) || time <= Date.now()) { setError("请选择未来的提醒时间"); return; }
    const recurrence = buildRecurrence();
    void run({ action: "create", text: text.trim(), dueAt: new Date(time).toISOString(), ...(recurrence ? { recurrence } : {}) });
  }
  function submitEdit() {
    if (!editing) return;
    const time = new Date(dueAt).getTime();
    if (!Number.isFinite(time)) { setError("请选择有效时间"); return; }
    const nextRecurrence = buildRecurrence();
    const recurrencePatch = editing.reportTarget ? {} : { recurrence: nextRecurrence ?? null };
    const payloadPatch = editingPayloadLocked ? {} : { text, ...recurrencePatch };
    void run({ action: "update", id: editing.id, revision: editing.revision, dueAt: new Date(time).toISOString(), ...payloadPatch });
  }
  const rankState = (state: AssistantReminder["state"]) => state === "delivering" ? 0 : state === "scheduled" ? 1 : state === "failed" ? 2 : 3;
  const sorted = [...reminders].sort((a, b) => {
    const ra = rankState(a.state), rb = rankState(b.state);
    if (ra !== rb) return ra - rb;
    if (ra <= 1) return a.dueAt - b.dueAt;
    return b.updatedAt - a.updatedAt;
  });
  return <section aria-labelledby="assistant-reminders-title">
    <div className="assistant-section-heading">
      <h3 id="assistant-reminders-title">提醒与进展汇报</h3>
      <span className="assistant-count">{reminders.filter(r => r.state === "scheduled" || r.state === "delivering").length}</span>
      {enabled && !creating && <Button disabled={busy} onClick={() => {
        setEditing(undefined); setCreating(true); setText(""); setDueAt(toLocalDatetimeInput(Date.now() + 15 * 60_000));
        setFrequency(""); setWeekdays([]); setError(""); requestId.current = crypto.randomUUID();
      }}>新建提醒</Button>}
    </div>
    <p className="assistant-hint">支持直接对助手说或手动新建一次性/周期提醒 · 本机时区 {Intl.DateTimeFormat().resolvedOptions().timeZone}。到点自动送达并触发系统通知，错过后恢复补发。</p>
    {!enabled && <p className="assistant-hint">请先打开个人助手，再登记提醒。</p>}
    {error && <p role="alert" className="assistant-error">{error}</p>}
    {creating && <fieldset disabled={busy} className="assistant-reminder-form assistant-reminder-inline-edit">
      <label className="assistant-form-field">提醒内容<input aria-label="提醒内容" maxLength={2000} placeholder="例如：十分钟后喝水 / 准备站会" value={text} onChange={e => { setText(e.target.value); requestId.current = crypto.randomUUID(); }} /></label>
      <div className="assistant-reminder-edit-grid">
        <label className="assistant-form-field">提醒时间<input aria-label="提醒时间" type="datetime-local" step="1" value={dueAt} onChange={e => { setDueAt(e.target.value); requestId.current = crypto.randomUUID(); }} /></label>
        <label className="assistant-form-field">重复周期<select aria-label="重复周期" value={frequency} onChange={e => { setFrequency(e.target.value as "" | AssistantReminderFrequency); if (e.target.value !== "weekly") setWeekdays([]); requestId.current = crypto.randomUUID(); }}>
          <option value="">不重复（一次性）</option>
          <option value="daily">每天</option>
          <option value="weekly">每周（可选星期）</option>
          <option value="monthly">每月</option>
        </select></label>
      </div>
      {frequency === "weekly" && <div className="assistant-form-field" role="group" aria-label="重复星期">
        <span>重复星期（不选则按提醒日每周循环）</span>
        <div className="assistant-reminder-weekdays">
          {REMINDER_WEEKDAY_NAMES.map((name, idx) => {
            const day = idx + 1;
            const checked = weekdays.includes(day);
            return <label key={day} className="assistant-reminder-weekday">
              <input type="checkbox" checked={checked} onChange={() => toggleWeekday(day)} />周{name}
            </label>;
          })}
        </div>
      </div>}
      <div className="assistant-reminder-edit-actions">
        <Button variant="primary" disabled={!text.trim() || !dueAt || busy} onClick={submitCreate}>创建提醒</Button>
        <Button onClick={reset}>取消</Button>
      </div>
    </fieldset>}
    {!reminders.length && !creating && <p className="assistant-hint">暂无提醒，可以点击上方“新建提醒”，或直接告诉助手“十分钟后提醒我喝水”。</p>}
    <div className="assistant-reminder-list">
      {sorted.map(row => {
        const isEditing = editing?.id === row.id;
        const statusLabel = formatReminderStateLabel(row);
        return <article key={row.id} className="assistant-task assistant-reminder-card" data-state={row.state}>
          <div className="assistant-reminder-row">
            <div className="assistant-reminder-main">
              <strong className="assistant-reminder-text">{row.reportTarget ? "进展汇报：" : ""}{row.text}</strong>
              <p className="assistant-hint assistant-reminder-meta">
                {new Date(row.dueAt).toLocaleString()}
                {row.recurrence ? ` · ${formatRecurrenceLabel(row.recurrence)}` : ""}
                {row.deliveredAt && row.deliveredAt - row.dueAt >= 60_000 ? " · 延迟送达" : ""}
              </p>
              {row.reportTarget && <p className="assistant-hint assistant-reminder-note">绑定一次派工回执；仅查询状态与摘要，不包含后续新派工。</p>}
              {row.state === "failed" && !row.reportTarget && <p className="assistant-hint assistant-reminder-note">{t("assistantPanel.reminderRetryHint")}</p>}
              {row.state === "delivering" && <p className="assistant-hint assistant-reminder-note">已开始投递，暂不可编辑或取消。</p>}
            </div>
            <div className="assistant-reminder-side">
              <span className="assistant-reminder-state" data-state={row.state}>{statusLabel}</span>
              {enabled && row.state === "failed" && <>
                {!row.reportTarget && <Button disabled={busy} title={t("assistantPanel.reminderRetryHint")} onClick={() => void run({ action: "update", id: row.id, revision: row.revision, dueAt: new Date(Date.now() + 1000).toISOString() })}>{t("common.retry")}</Button>}
                {row.seriesId ? <StopReminderSeries row={row} busy={busy}
                  onConfirm={() => void run({ action: "cancel", id: row.id, revision: row.revision })} /> :
                  <Button disabled={busy} onClick={() => void run({ action: "cancel", id: row.id, revision: row.revision })}>{t("common.cancel")}</Button>}
              </>}
              {enabled && row.state === "scheduled" && !isEditing && <>
                <Button disabled={busy} onClick={() => {
                  const rule = row.recurrence ? (typeof row.recurrence === "string" ? { frequency: row.recurrence } : row.recurrence) : undefined;
                  setEditing(row); setText(row.text); setDueAt(toLocalDatetimeInput(row.dueAt)); setFrequency(rule?.frequency ?? ""); setWeekdays(rule?.weekdays ?? []); requestId.current = crypto.randomUUID(); setError("");
                }}>编辑</Button>
                {row.seriesId ? <StopReminderSeries row={row} busy={busy}
                  onConfirm={() => void run({ action: "cancel", id: row.id, revision: row.revision })} /> :
                  <Button disabled={busy} onClick={() => void run({ action: "cancel", id: row.id, revision: row.revision })}>取消提醒</Button>}
              </>}
            </div>
          </div>
          {isEditing && <fieldset disabled={busy} className="assistant-reminder-form assistant-reminder-inline-edit">
            {editingPayloadLocked && <p className="assistant-hint">{t("assistantPanel.reminderPayloadLockedHint")}</p>}
            <label className="assistant-form-field">提醒内容<input aria-label="提醒内容" maxLength={2000} readOnly={editingPayloadLocked} value={text} onChange={e => { setText(e.target.value); requestId.current = crypto.randomUUID(); }} /></label>
            <div className="assistant-reminder-edit-grid">
              <label className="assistant-form-field">提醒时间<input aria-label="提醒时间" type="datetime-local" step="1" value={dueAt} onChange={e => { setDueAt(e.target.value); requestId.current = crypto.randomUUID(); }} /></label>
              {!editing.reportTarget && <label className="assistant-form-field">重复周期<select aria-label="重复周期" disabled={editingPayloadLocked} value={frequency} onChange={e => { setFrequency(e.target.value as "" | AssistantReminderFrequency); if (e.target.value !== "weekly") setWeekdays([]); requestId.current = crypto.randomUUID(); }}>
                <option value="">不重复（一次性）</option>
                <option value="daily">每天</option>
                <option value="weekly">每周（可选星期）</option>
                <option value="monthly">每月</option>
              </select></label>}
            </div>
            {!editing.reportTarget && frequency === "weekly" && <div className="assistant-form-field" role="group" aria-label="重复星期">
              <span>重复星期（不选则按提醒日每周循环）</span>
              <div className="assistant-reminder-weekdays">
                {REMINDER_WEEKDAY_NAMES.map((name, idx) => {
                  const day = idx + 1;
                  const checked = weekdays.includes(day);
                  return <label key={day} className="assistant-reminder-weekday">
                    <input type="checkbox" disabled={editingPayloadLocked} checked={checked} onChange={() => toggleWeekday(day)} />周{name}
                  </label>;
                })}
              </div>
            </div>}
            <div className="assistant-reminder-edit-actions">
              <Button variant="primary" disabled={!text.trim() || !dueAt || busy} onClick={submitEdit}>保存提醒</Button>
              <Button onClick={reset}>放弃编辑</Button>
            </div>
          </fieldset>}
        </article>;
      })}
    </div>
    <p className="assistant-hint">“已提醒”表示已写入助手聊天记录，并在窗口未聚焦时尝试发送系统通知。</p>
  </section>;
}
