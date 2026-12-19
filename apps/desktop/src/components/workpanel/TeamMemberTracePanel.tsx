import { useTranslation } from "react-i18next";
import { useMemberTranscript } from "../use-member-transcript";
import { useAppStore } from "../../stores/app-store";
import type { TeamMemberTraceSelection } from "../../stores/app-state";
import { SubagentPanel } from "./SubagentPanel";
import { MemberTraceContext } from "../../lib/tool-detail-session-context";
import { ChatTranscript } from "../ChatTranscript";


/** Read-only member transcript hosted beside the shared team discussion. */
export function TeamMemberTracePanel({ selection, visible = true }: { selection: TeamMemberTraceSelection; visible?: boolean }) {
  const { t } = useTranslation();
  const child = useAppStore(state => state.subagentPanel);
  const { messages, loading, failed, retry, hasMoreBefore, loadOlder } = useMemberTranscript(selection.memberSessionId);
  const isRunning = useAppStore(state => state.runningSessions[selection.memberSessionId] ?? false);

  return (
    <MemberTraceContext.Provider value={true}>
      {child?.sessionId === selection.memberSessionId ? (
        <SubagentPanel selection={child} memberMessages={messages} />
      ) : (
        <section className="subagent-panel" data-testid="team-member-trace-panel" aria-label={selection.memberName}>
          {failed && <button type="button" onClick={retry}>{t("common.retry")}</button>}
          <ChatTranscript
            sessionId={selection.memberSessionId}
            messages={messages}
            hasMoreBefore={hasMoreBefore}
            onLoadOlder={loadOlder}
            isRunning={isRunning}
            sessionLoading={loading}
            settleInitial={messages.length > 0}
            paneVisible={visible}
          />
        </section>
      )}
    </MemberTraceContext.Provider>
  );
}
