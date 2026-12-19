import { TeamMemberPreview } from "./TeamMemberPreview";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamConversation } from "@asterdesk/shared";
import { teamIdentities, teamMemberExecution, teamRunsForRound } from "./team-conversation-actions";
import { useAppStore } from "../stores/app-store";
import { TeamAvatar } from "./TeamAvatar";
import "./team-progress.css";

export function TeamProgressCard({ team, roundId, messageId }: { team: TeamConversation; roundId: string; messageId?: string }) {
  const { t } = useTranslation();
  const open = useAppStore(state => state.openTeamMemberTrace);
  const statuses = useAppStore(state => state.agentStatuses);
  const deliveries = (team.activity ?? []).filter(item => item.roundId === roundId);
  const identities = teamIdentities(team);
  const members = team.members.filter(member => deliveries.some(item => item.targetMemberId === member.id));
  const run=teamRunsForRound(team,roundId).at(-1);
  const active = Boolean(run?.executions.some(e=>e.status==="running")) || deliveries.some(item => ["queued", "running"].includes(item.status));
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const taskRows=(all=false)=>{
    if(!run)return null;
    const running=run.executions.filter(e=>e.status==="running");
    const ready=run.executions.filter(e=>e.status==="pending"&&e.dependsOn.every(id=>run.executions.some(up=>up.id===id&&up.status==="completed")));
    const current=all?run.executions:running.length?running:ready.length?ready:run.executions.slice(-1);
    return current.map(execution=>{const identity=identities.get(execution.assigneeId);const seconds=execution.startedAt?Math.max(0,Math.floor((Date.parse(execution.endedAt??new Date(now).toISOString())-Date.parse(execution.startedAt))/1000)):0;
      return <button key={execution.id} type="button" data-execution-id={execution.id} data-status={execution.status} disabled={!identity?.trace} onClick={()=>identity?.trace&&open({...identity.trace,executionId:execution.id})}>
        <TeamAvatar name={identity?.name??execution.assigneeId} tone={identity?.tone}/><span className="team-progress-copy"><strong>{execution.taskId} · {identity?.name}</strong>{execution.status==="running"&&<TeamMemberPreview sessionId={execution.sessionId} since={execution.startedAt}/>}</span><span className="team-progress-state">{t(`teamConversation.${execution.status}`)}<small>{t("teamConversation.metrics",{seconds,steps:execution.steps})}</small></span></button>;
    });
  };
  return <section className="team-progress-card" data-testid="team-progress-card" data-message-id={messageId}>
    <header><strong>{t("teamConversation.progress")}</strong><span>{t(active ? "teamConversation.running" : "teamConversation.settled")}</span></header>
    {run ? <>{taskRows()}<details><summary>{t("teamConversation.allTasks",{count:run.executions.length})}</summary>{taskRows(true)}</details></> : members.map(member => {
      const identity = identities.get(member.id);
      const work = deliveries.filter(item => item.targetMemberId === member.id);
      const last = teamMemberExecution(work)!;
      const seconds = Math.floor(work.reduce((total, item) => total + (item.startedAt
        ? Math.max(0, Date.parse(item.endedAt ?? (item.status === "running" ? new Date(now).toISOString() : item.startedAt)) - Date.parse(item.startedAt)) : 0), 0) / 1000);
      const activity = member.sessionId ? statuses[member.sessionId]?.activity : undefined;
      return <button type="button" key={member.id} disabled={!identity?.trace} data-status={last.status}
        onClick={() => identity?.trace && open(identity.trace)}>
        <TeamAvatar name={member.name} tone={identity?.tone} />
        <span className="team-progress-copy"><strong>{member.name}</strong><span>{member.role}</span>{last.status==="running"&&member.sessionId&&<TeamMemberPreview sessionId={member.sessionId} since={last.startedAt}/>}</span>
        <span className="team-progress-state">{t(`teamConversation.${last.status}`)}{last.status === "running" && <span className="team-progress-dots" aria-hidden="true">…</span>}<small>{t("teamConversation.metrics", { seconds, steps: work.reduce((sum, item) => sum + item.steps, 0) })}</small>{activity && last.status === "running" ? <small>{t("teamConversation.liveActivity")}</small> : null}</span>
      </button>;
    })}
  </section>;
}
