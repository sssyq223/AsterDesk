import { useEffect, useState } from "react";
import { Bell, Sparkles } from "lucide-react";
import { subscribeAssistantReminderPing } from "../lib/assistant-chime";
import { resolveAssistantMood, type AssistantMood } from "../lib/assistant-mood";
import "./assistant-status-mood.css";

const REMINDER_MOOD_DURATION_MS = 10_000;

function GeometricFace({ mood }: { mood: AssistantMood }) {
  return (
    <span className="assistant-mood-face" data-mood={mood} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
        <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeWidth="1.6" opacity="0.28" />
        {mood === "reminder" ? (
          <>
            <path d="M7.5 11.2c.8-1.2 2.2-1.2 3 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            <path d="M13.5 11.2c.8-1.2 2.2-1.2 3 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            <path d="M9.5 15c1.4 1.3 3.6 1.3 5 0" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </>
        ) : (
          <g className="assistant-mood-eyes">
            <circle className="assistant-mood-eye" cx="9" cy="10.8" r={mood === "attention" ? "1.55" : "1.3"} fill="currentColor" />
            <circle className="assistant-mood-eye" cx="15" cy="10.8" r={mood === "attention" ? "1.55" : "1.3"} fill="currentColor" />
            {mood === "thinking" ? (
              <circle cx="12" cy="15.4" r="1.15" stroke="currentColor" strokeWidth="1.4" />
            ) : mood === "tool" || mood === "delegating" ? (
              <path d="M9.8 15.2h4.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            ) : (
              <path d="M9.6 14.8c1.3 1.1 3.5 1.1 4.8 0" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            )}
          </g>
        )}
      </svg>
      {mood === "tool" ? (
        <span className="assistant-mood-accent is-sparkle">
          <Sparkles size={10} />
        </span>
      ) : mood === "reminder" ? (
        <span className="assistant-mood-accent is-bell">
          <Bell size={10} />
        </span>
      ) : mood === "delegating" || mood === "attention" ? (
        <span className="assistant-mood-accent is-dot" />
      ) : null}
    </span>
  );
}

export function AssistantStatusMood({
  runProgressKey,
  isRunning = false,
  hasActiveDelegation = false,
  waitingConfirmation = false,
}: {
  runProgressKey?: string;
  isRunning?: boolean;
  hasActiveDelegation?: boolean;
  waitingConfirmation?: boolean;
}) {
  const [reminderAlertActive, setReminderAlertActive] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeAssistantReminderPing(() => {
      setReminderAlertActive(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setReminderAlertActive(false), REMINDER_MOOD_DURATION_MS);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);

  const descriptor = resolveAssistantMood({
    runProgressKey,
    isRunning,
    hasActiveDelegation,
    reminderAlertActive,
    waitingConfirmation,
  });

  return (
    <div
      className="assistant-status-mood"
      data-mood={descriptor.mood}
      data-compact={descriptor.showLabel ? "false" : "true"}
      role="status"
      aria-live="polite"
      aria-label={descriptor.label}
      title={descriptor.label}
    >
      <GeometricFace mood={descriptor.mood} />
      {descriptor.showLabel ? (
        <span className="assistant-status-mood-label">{descriptor.label}</span>
      ) : null}
    </div>
  );
}
