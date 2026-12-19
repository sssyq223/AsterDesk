import {useEffect,useState} from "react";
import { useTeamConversation } from "../use-team-conversation";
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
  const {team}=useTeamConversation(selection.executionId?selection.teamSessionId:undefined);
  const execution=team?.executionRuns?.flatMap(run=>run.executions).find(item=>item.id===selection.executionId);
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{if(!visible||execution?.status!=="running")return;setNow(Date.now());const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[visible,execution?.status,execution?.id]);
  const child = useAppStore(state => state.subagentPanel);
  const { messages, loading, failed, retry, hasMoreBefore, loadOlder } = useMemberTranscript(selection.memberSessionId);
  const isRunning = useAppStore(state => state.runningSessions[selection.memberSessionId] ?? false);

  return (
    <MemberTraceContext.Provider value={true}>
      {child?.sessionId === selection.memberSessionId ? (
        <SubagentPanel selection={child} memberMessages={messages} />
      ) : (
        <section className="subagent-panel" data-testid="team-member-trace-panel" aria-label={selection.memberName}>
          {execution && <header className="team-execution-heading" data-execution-id={execution.id}>
            <strong>{t("teamConversation.executionTask",{task:execution.taskId})} · {t(`teamConversation.${execution.status}`)}</strong>
            <small title={execution.id}>{execution.id.slice(0,8)} · {t("teamConversation.metrics",{seconds:execution.startedAt?Math.max(0,Math.floor((Date.parse(execution.endedAt??new Date(now).toISOString())-Date.parse(execution.startedAt))/1000)):0,steps:execution.steps})}</small>
            {execution.artifacts.map(path=><small key={path}>{path}</small>)}
          </header>}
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
