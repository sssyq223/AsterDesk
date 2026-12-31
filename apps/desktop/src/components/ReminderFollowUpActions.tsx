import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { useReminderCheckIn } from "../lib/assistant-reminder-actions";

type Props = { feedback: ReturnType<typeof useReminderCheckIn>; className: string; disabled: boolean };

export function ReminderFollowUpActions(props: Props) {
  const { t } = useTranslation();
  const { feedback, className, disabled } = props;
  if (!feedback.entry || feedback.entry.checked) return null;
  if (feedback.entry.skipped) return <span role="status">{t("reminderFollowUp.skippedOccurrence")}</span>;
  return <>
    <FollowUpControls {...props} />
    {feedback.entry.skipped === false && <button type="button" className={className} disabled={disabled || feedback.checkInDisabled}
      onClick={() => feedback.followUp("skip")}>{t("reminderFollowUp.skipOccurrence")}</button>}
  </>;
}

function FollowUpControls({ feedback, className, disabled }: Props) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const { entry, followUp, checkInDisabled } = feedback;
  if (!entry || entry.checked) return null;
  const button = { className, disabled: disabled || checkInDisabled, type: "button" as const };
  const now = Date.now();
  const policy = entry.followUp;
  if (!policy) {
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
