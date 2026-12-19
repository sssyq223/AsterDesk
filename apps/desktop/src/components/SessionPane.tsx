import { memo, useMemo } from "react";
import { ChatTranscript } from "./ChatTranscript";
import { useAppStore } from "../stores/app-store";
import { headPermission, sessionPermissions } from "../lib/pending-permissions";
import { headAsk } from "../lib/pending-asks";
import { useTranscriptView } from "../hooks/use-transcript-view";
import { useTeamConversation } from "./use-team-conversation";
import { projectTeamProgress } from "./team-conversation-actions";

/**
 * One retained conversation pane (ADR 0137).
 *
 * The chat surface mounts one of these per retained session and keys it on the
 * session id, so a pane's transcript DOM, scroll offset, and mounted-row window
 * belong to that session for the pane's whole lifetime. Switching sessions then
 * reveals an already-painted pane instead of re-pointing one shared transcript
 * at different data, which is what made the chat area flash.
 *
 * A pane reads the live `messages` projection while it owns the store-active
 * session, and its retained snapshot once another session takes over. That way
 * leaving a session never blanks the pane the user can come back to.
 */
export const SessionPane = memo(function SessionPane({
  sessionId,
  visible,
}: {
  sessionId: string;
  visible: boolean;
}) {
  const transcript = useTranscriptView(sessionId);
  const isTeamConversation = useAppStore((state) =>
    state.sessions.find((session) => session.id === sessionId)?.kind === "team",
  );
  const { team } = useTeamConversation(isTeamConversation && visible ? sessionId : undefined);
  const messages = useMemo(() => isTeamConversation && !transcript.historical
    ? projectTeamProgress(transcript.messages, team)
    : transcript.messages, [isTeamConversation, transcript.historical, transcript.messages, team]);
  const sessionHasHistory = useAppStore((state) => {
    const summary = state.sessions.find((session) => session.id === sessionId);
    // A missing summary is the creation/reveal window, not evidence that this
    // pane has durable history. Treating selection itself as history makes a
    // new conversation flash the full transcript skeleton before its first
    // prompt exists.
    if (!summary) return false;
    return (
      summary.messageCount > 0 ||
      (state.sessionHistory[sessionId]?.messageStart ?? 0) > 0
    );
  });
  const sessionHydrating = useAppStore(
    (state) => state.selectingSessionId === sessionId && sessionHasHistory,
  );
  const loadTranscriptPage = useAppStore((state) => state.loadTranscriptPage);
  const returnToLatest = useAppStore((state) => state.returnToLatestTranscript);
  const isRunning = useAppStore(
    (state) => state.runningSessions[sessionId] ?? false,
  );
  const pendingPermission = useAppStore((state) =>
    headPermission(state.pendingPermissions, sessionId),
  );
  const queuedPermissions = useAppStore((state) =>
    Math.max(0, sessionPermissions(state.pendingPermissions, sessionId).length - 1),
  );
  const askPending = useAppStore((state) =>
    Boolean(headAsk(state.pendingAsks, sessionId)),
  );
  const planningState = useAppStore((state) => state.planningStates[sessionId]);
  const searchTarget = useMemo(() => transcript.focus && transcript.parentMessage
    ? { ...transcript.focus, messageId: transcript.parentMessage.id, query: "" }
    : transcript.focus, [transcript.focus, transcript.parentMessage]);


  return (
    <div
      className="session-pane"
      data-session-pane={sessionId}
      data-visible={visible ? "true" : "false"}
      // Hidden panes keep their layout box (and therefore their scroll offset);
      // they are removed from the accessibility tree and from hit testing so
      // only the visible conversation can be read or operated.
      aria-hidden={visible ? undefined : true}
      inert={visible ? undefined : true}
    >
      <ChatTranscript
        sessionId={sessionId}
        messages={messages}
        compactTeamProgress={isTeamConversation && !transcript.historical}
        hasMoreBefore={transcript.hasMoreBefore}
        onLoadOlder={() => loadTranscriptPage(sessionId, "before")}
        searchTarget={searchTarget}
        readingWindow={transcript.historical}
        hasMoreAfter={transcript.hasMoreAfter}
        onLoadNewer={() => loadTranscriptPage(sessionId, "after")}
        onReturnToLatest={() => returnToLatest(sessionId)}
        navigationLoading={transcript.loading}
        sessionLoading={sessionHydrating}
        settleInitial={sessionHasHistory}
        isRunning={isRunning}
        pendingPermission={transcript.historical ? undefined : pendingPermission}
        queuedPermissions={queuedPermissions}
        askPending={transcript.historical ? false : askPending}
        planningState={transcript.historical ? undefined : planningState}
        paneVisible={visible}
      />
    </div>
  );
});
