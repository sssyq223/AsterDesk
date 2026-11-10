import { useEffect } from "react";
import { api } from "../lib/api";
import { installPerformanceDiagnostics } from "../lib/performance-diagnostics";
import { useAppStore } from "../stores/app-store";

export function usePerformanceDiagnostics(): void {
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void api.performanceDiagnostics().then(config => {
      if (cancelled || !config.enabled) return;
      stop = installPerformanceDiagnostics(() => {
        const state = useAppStore.getState();
        const status = state.activeSessionId ? state.agentStatuses[state.activeSessionId] : undefined;
        const last = state.messages.at(-1);
        return {
          sessionId: state.activeSessionId, selectingSessionId: state.selectingSessionId,
          phase: status?.activity?.phase ?? (state.isRunning ? "running" : "idle"), running: state.isRunning,
          activityAgeMs: Math.max(0, Date.now() - (status?.activity?.since ?? Date.now())),
          retryAttempt: status?.activity?.phase === "waiting-model" ? status.activity.retryAttempt ?? 0 : 0,
          messages: state.messages.length, retainedPanes: state.retainedSessionIds.length,
          retainedMessages: Object.values(state.retainedTranscripts).reduce((sum, messages) => sum + messages.length, 0),
          readingViews: Object.keys(state.transcriptViews).length,
          runningSessions: Object.values(state.runningSessions).filter(Boolean).length,
          lastRole: last?.role, lastStatus: last?.status, lastContentChars: last?.content?.length ?? 0,
        };
      }, rows => api.recordPerformanceDiagnostics(rows));
    }).catch(() => {});
    return () => { cancelled = true; stop?.(); };
  }, []);
}
