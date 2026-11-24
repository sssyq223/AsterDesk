import type { ReactNode } from "react";

/** Shared transient provider reconnect row. Callers own localization and actions. */
export function ProviderReconnectView({ phase, label, elapsedLabel, actions, retryElapsed = true }: {
  phase: string; label: ReactNode; elapsedLabel: ReactNode; actions?: ReactNode; retryElapsed?: boolean;
}) {
  return <div className="working-indicator run-activity-indicator" data-phase={phase}
    data-testid="run-activity-indicator" role="status" aria-live="polite">
    <span className="working-indicator-phase-icon" aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 8.82a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0M12 19h.01" />
      </svg>
    </span>
    {label}
    {actions}
    <span className={`working-elapsed${retryElapsed ? " run-activity-retry-elapsed" : ""}`}>{elapsedLabel}</span>
  </div>;
}
