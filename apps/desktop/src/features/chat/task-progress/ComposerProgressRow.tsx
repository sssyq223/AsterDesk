import { useMemo, type ReactNode } from "react";
import { isTaskProgressEnabled, latestTaskProgress } from "@asterdesk/shared";
import { useAppStore } from "../../../stores/app-store";
import { isTerminalProgress, progressState } from "./model";
import { HostContextCards } from "../context/HostContextCards";
import { TaskProgressCard } from "./TaskProgressCard";

/** Own subscriptions here so progress never adds draft state to the composer. */
export function ComposerProgressRow({ changes }: { changes: ReactNode }) {
  const enabled = useAppStore(state => isTaskProgressEnabled(state.plugins, state.workspace?.path));
  const messages = useAppStore(state => state.messages);
  const sessionId = useAppStore(state => state.activeSessionId);
  const selectingSessionId = useAppStore(state => state.selectingSessionId);
  const running = useAppStore(state => !!state.activeSessionId && !!state.runningSessions[state.activeSessionId]);
  const result = useAppStore(state => state.activeSessionId ? state.latestTurnResults[state.activeSessionId] : undefined);
  const awaiting = useAppStore(state => {
    const id = state.activeSessionId;
    return !!id && (!!state.pendingPermissions[id]?.length || !!state.pendingAsks[id]?.length ||
      state.pendingPlans[id]?.status === "pending");
  });
  const readOnly = useAppStore(state => {
    const session = state.sessions.find(item => item.id === state.activeSessionId);
    return session?.source === "pi-native" && session.capabilities?.canPrompt !== true;
  });
  const snapshot = useMemo(() => latestTaskProgress(messages), [messages]);
  const leaving = !!selectingSessionId && selectingSessionId !== sessionId;
  const visible = enabled && !!sessionId && !leaving && snapshot && !isTerminalProgress(snapshot);
  const state = visible ? progressState(snapshot, running, result, readOnly, messages, awaiting) : null;
  // An empty row is display:none; changes retain their own loaded-session and
  // running guards, including when there is no task progress.
  return <>
    <HostContextCards />
    <div className="composer-progress-row">
      {visible && state ? <TaskProgressCard key={JSON.stringify([sessionId, snapshot.taskId])}
        snapshot={snapshot} state={state} /> : null}
      {changes}
    </div>
  </>;
}
