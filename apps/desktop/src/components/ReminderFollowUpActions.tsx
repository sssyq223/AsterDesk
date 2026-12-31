import { useEffect, useRef, useState } from "react";
import { DEFAULT_FOLLOW_UP_SETTINGS, isFollowUpSettings, type AssistantFollowUpSettings } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import type { useReminderCheckIn } from "../lib/assistant-reminder-actions";

type Props = { feedback: ReturnType<typeof useReminderCheckIn>; className: string; disabled: boolean };

export function ReminderFollowUpActions(props: Props) {
  const { t } = useTranslation();
  const { feedback, className, disabled } = props;
  if (!feedback.entry || feedback.entry.checked) return null;
  if (feedback.entry.skipped) return <span role="status">{t("reminderFollowUp.skippedOccurrence")}</span>;
  return <>
    <FollowUpControls key={feedback.entry.revision} {...props} />
    {feedback.entry.skipped === false && <button type="button" className={className} disabled={disabled || feedback.checkInDisabled}
      onClick={() => feedback.followUp("skip")}>{t("reminderFollowUp.skipOccurrence")}</button>}
  </>;
}

type ReviewProps = {
  initial: AssistantFollowUpSettings;
  timeZone: string;
  dueAt?: number;
  replacing?: boolean;
  className: string;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: (settings: AssistantFollowUpSettings) => void;
};

function preview(settings: AssistantFollowUpSettings, start: number, timeZone: string) {
  try {
    const date = new Intl.DateTimeFormat("en-US", { timeZone });
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
    const at = (minutes: number) => start + minutes * 60_000;
    const cutoff = at(settings.cutoffMinutes);
    if (date.format(start) !== date.format(cutoff)) return "midnight";
    const times = [clock.format(at(settings.firstMinutes))];
    if (settings.rounds === 2) times.push(clock.format(at(settings.finalMinutes)));
    return { times: times.join(" · "), cutoff: clock.format(cutoff) };
  } catch {
    return "unavailable";
  }
}

export function FollowUpReview({ initial, timeZone, dueAt, replacing, className, disabled, onCancel, onConfirm }: ReviewProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (dueAt !== undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 60_000 - (now % 60_000));
    return () => window.clearTimeout(timer);
  }, [now, dueAt]);
  const settings = draft.rounds === 1 ? { ...draft, finalMinutes: draft.firstMinutes } : draft;
  const result = isFollowUpSettings(settings) ? preview(settings, dueAt ?? now, timeZone) : "invalid";
  const unchanged = replacing && initial.rounds === settings.rounds && initial.firstMinutes === settings.firstMinutes &&
    initial.finalMinutes === settings.finalMinutes && initial.cutoffMinutes === settings.cutoffMinutes;
  const field = (name: "firstMinutes" | "finalMinutes" | "cutoffMinutes") => (
    <label>{t(`reminderGoal.${name}`)}
      <input name={name} type="number" min={5} max={720} step={1} required
        value={Number.isFinite(draft[name]) ? draft[name] : ""}
        onChange={e => setDraft({ ...draft, [name]: e.currentTarget.valueAsNumber })} />
    </label>
  );
  return (
    <fieldset disabled={disabled} className="assistant-follow-up-review">
      <legend>{dueAt === undefined ? t("reminderFollowUp.ask") : t("reminderSeries.ask")}</legend>
      <span>{dueAt === undefined ? t("reminderGoal.manual") : t("reminderGoal.automatic")}</span>
      <div className="assistant-follow-up-fields">
        <label>{t("reminderGoal.rounds")}
          <select name="rounds" value={draft.rounds} onChange={e => setDraft({ ...draft, rounds: e.target.value === "1" ? 1 : 2 })}>
            <option value="1">1</option><option value="2">2</option>
          </select>
        </label>
        {field("firstMinutes")}
        {draft.rounds === 2 && field("finalMinutes")}
        {field("cutoffMinutes")}
      </div>
      {typeof result === "string" ? <span role="alert">{result === "unavailable" ? t("reminderSeries.unavailable") : t(`reminderGoal.${result}`)}</span>
        : <strong role="status">{t("reminderGoal.preview", { ...result, rounds: settings.rounds, timeZone })}</strong>}
      <span>{t("reminderGoal.risk")}</span>
      {dueAt !== undefined && <span>{t("reminderSeries.reset")}</span>}
      {replacing && <strong>{t("reminderGoal.replace")}</strong>}
      <div className="assistant-follow-up-buttons">
        <button type="button" className={className} disabled={disabled || unchanged || typeof result === "string"}
          onClick={() => {
            const start = dueAt ?? Date.now();
            if (typeof preview(settings, start, timeZone) === "string") { setNow(start); return; }
            onConfirm(settings);
          }}>{replacing ? t("reminderGoal.save") : dueAt === undefined ? t("reminderFollowUp.start") : t("reminderSeries.confirm")}</button>
        <button type="button" className={className} onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </fieldset>
  );
}

function FollowUpControls({ feedback, className, disabled }: Props) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const disclosure = useRef<HTMLButtonElement>(null);
  const { entry, followUp, checkInDisabled } = feedback;
  if (!entry || entry.checked) return null;
  const button = { className, disabled: disabled || checkInDisabled, type: "button" as const };
  const now = Date.now();
  const policy = entry.followUp;
  if (!policy) {
    if (entry.configurable) return <>
      <button {...button} ref={disclosure} aria-expanded={confirming}
        onClick={() => setConfirming(!confirming)}>{t("reminderFollowUp.ask")}</button>
      {confirming && <FollowUpReview initial={DEFAULT_FOLLOW_UP_SETTINGS} disabled={button.disabled}
        timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone} className={className}
        onCancel={() => { setConfirming(false); disclosure.current?.focus(); }}
        onConfirm={settings => { setConfirming(false); followUp("start", settings); }} />}
    </>;
    if (new Date(now).toDateString() !== new Date(now + 120 * 60_000).toDateString()) {
      return <span>{t("reminderFollowUp.late")}</span>;
    }
    if (!confirming) return <button {...button} onClick={() => setConfirming(true)}>{t("reminderFollowUp.ask")}</button>;
    return <>
      <span>{t("reminderFollowUp.detail")}</span>
      <button {...button} onClick={() => { setConfirming(false); followUp("start"); }}>{t("reminderFollowUp.start")}</button>
      <button {...button} onClick={() => setConfirming(false)}>{t("reminderFollowUp.cancel")}</button>
    </>;
  }
  if (policy.status === "muted") return <span>{t("reminderFollowUp.muted")}</span>;
  if (policy.status === "finished" || now >= policy.cutoffAt) return <span>{t("reminderFollowUp.ended")}</span>;
  const time = new Date(policy.nextAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return <>
    <span>{t("reminderFollowUp.next", { time })}</span>
    {now + 10 * 60_000 < policy.cutoffAt && <button {...button} onClick={() => followUp("snooze")}>{t("reminderFollowUp.defer")}</button>}
    <button {...button} onClick={() => followUp("mute")}>{t("reminderFollowUp.stop")}</button>
  </>;
}
