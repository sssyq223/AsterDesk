import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import { SlidersHorizontal } from "lucide-react";
import { api } from "../lib/api";
import { useAssistantTaskSnapshot } from "../lib/use-assistant-task-snapshot";
import { AssistantPanelView } from "./AssistantPanel";
import { AssistantPersonaDialog } from "./AssistantPersonaDialog";
import { AssistantReminderPopover } from "./AssistantReminderPopover";
import { AssistantWorkOverview } from "./AssistantWorkOverview";
import "./assistant-top-right-bar.css";

/**
 * Unified top-right minimalist icon bar for the personal assistant chat:
 * Reminders · Delegation overview · Settings.
 */
export function AssistantTopRightBar({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const taskSource = useAssistantTaskSnapshot();
  const { snapshot, refresh, mutate } = taskSource;
  const [managingPanel, setManagingPanel] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const restoreSettingsFocus = useRef(false);
  useLayoutEffect(() => {
    if (settingsOpen) restoreSettingsFocus.current = true;
    else if (restoreSettingsFocus.current) {
      settingsTrigger.current?.focus();
      restoreSettingsFocus.current = false;
    }
  }, [settingsOpen]);

  const source = snapshot?.sessions.find((s) => s.sessionId === sessionId);
  const sessionReminders = source
    ? (snapshot?.reminders ?? []).filter((r) => r.sourceSessionId === sessionId)
    : [];
  const scheduledTasks = (snapshot?.tasks ?? []).filter(
    (task) =>
      task.sourceSessionId === sessionId &&
      (task.state === "scheduled" ||
        (task.state === "needs_confirmation" && task.resumeState === "pending" && task.startAt !== undefined)),
  );

  return (
    <>
      {managingPanel ? (
        <AssistantPanelView taskSource={taskSource} onClose={() => setManagingPanel(false)} />
      ) : null}
      {settingsOpen ? (
        <AssistantPersonaDialog sessionId={sessionId} onClose={() => setSettingsOpen(false)} />
      ) : null}
      {!managingPanel &&
        !settingsOpen &&
        createPortal(
          <div className="assistant-top-right-bar" role="toolbar" aria-label={t("assistantNaturalFollowUps.toolbar")}>
            <AssistantReminderPopover
              key={sessionId}
              policySource={taskSource.reminderPolicySource}
              variant="icon"
              alwaysShowTrigger
              enabled={Boolean(snapshot?.primarySessionId)}
              reminders={sessionReminders}
              onChanged={async () => {
                await refresh();
              }}
            />
            <AssistantWorkOverview
              variant="icon"
              alwaysShowTrigger
              hideFinished
              sessionId={sessionId}
              scheduledTasks={scheduledTasks}
              onTaskControl={async (input) => {
                await mutate(() => api.assistantControl(input));
              }}
              onOpenPanel={() => setManagingPanel(true)}
            />
            <button
              ref={settingsTrigger}
              type="button"
              className="assistant-topbar-icon-btn"
              aria-label={t("assistantNaturalFollowUps.settings")}
              title={t("assistantNaturalFollowUps.settings")}
              aria-haspopup="dialog"
              onClick={() => setSettingsOpen(true)}
            >
              <SlidersHorizontal size={16} aria-hidden="true" />
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
