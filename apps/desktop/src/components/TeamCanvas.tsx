import { TeamRosterOverview } from "./TeamRosterOverview";
import type { TeamConversation } from "@asterdesk/shared";
import { useId, useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { teamIdentities, teamMemberExecution } from "./team-conversation-actions";
import { layoutTeamCanvas, teamTaskArtifact, teamTaskCaption, teamCanvasNodeState } from "./team-canvas-layout";
import { TeamCanvasViewport } from "./TeamCanvasViewport";
import { TeamAvatar } from "./TeamAvatar";
import { useAppStore } from "../stores/app-store";

export function TeamCanvas({ team }: { team: TeamConversation | null }) {
  const { t } = useTranslation();
  const open = useAppStore(state => state.openTeamMemberTrace);
  const [selected, setSelected] = useState<string>();
  const marker = useId();
  const [version,setVersion] = useState<number>();
  const [now,setNow] = useState(Date.now());
  const running=team?.executionRuns?.some(run=>run.executions.some(e=>e.status==="running")) ?? false;
  useEffect(()=>{if(!running)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[running]);
  if (!team) return <p>{t("teamConversation.loading")}</p>;
  const identities = teamIdentities(team);
  const versions=team.planHistory?.length ? team.planHistory : team.plan ? [team.plan] : [];
  const plan = versions.find(item=>item.version===version) ?? versions.at(-1);
  const run=team.executionRuns?.find(item=>item.id===plan?.executionRunId);
  const tasks = plan?.plan.tasks ?? [];
  const roots = new Set((team.activity ?? []).filter(item => plan?.dispatchIds.includes(item.id)).map(item => item.roundId));
  const activity = (team.activity ?? []).filter(item => roots.has(item.roundId));
  const graph = layoutTeamCanvas(tasks, activity, plan?.dispatchIds ?? [], run);
  return <section className="team-canvas" data-testid="team-canvas">
    <header className="team-canvas-heading"><h3>{t("teamConversation.canvas")}</h3>{!!tasks.length&&<small>{t("teamConversation.nodeHint")}</small>}</header>
    {versions.length>0 && <label className="team-canvas-history">{t("teamConversation.executionHistory")}<select aria-label={t("teamConversation.executionHistory")} value={plan?.version} onChange={event=>setVersion(Number(event.target.value))}>
      {versions.map(item=><option key={item.version} value={item.version}>{t("teamConversation.planVersion",{version:item.version})}{item.executionRunId ? ` · ${item.executionRunId.slice(0,8)}` : ` · ${t("teamConversation.legacyPlan")}`}</option>)}
    </select></label>}
    {plan ? <p className="team-canvas-goal" title={plan.plan.goal}>{plan.plan.goal}</p> : <TeamRosterOverview team={team}/>}
    {!!tasks.length && <TeamCanvasViewport key={plan?.executionRunId ?? plan?.version} width={graph.width} height={graph.height} storageKey={`asterdesk.teamCanvas.v1:${team.id}:${plan?.executionRunId ?? plan?.version}`}>
      <div className="team-canvas-graph" style={{ width:graph.width,height:graph.height }}>
        <svg viewBox={`0 0 ${graph.width} ${graph.height}`} preserveAspectRatio="none" aria-label={t("teamConversation.dependencies")}>
          <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7 Z" fill="context-stroke" /></marker></defs>
          {graph.edges.map(edge => <path key={`${edge.from}:${edge.to}`} d={edge.path}
            data-edge={`${edge.from}:${edge.to}`} data-delivered={edge.delivered}
            className="team-canvas-edge" markerEnd={`url(#${marker})`} />)}
        </svg>
        {graph.nodes.map(node => {
          const { task } = node;
          const identity = identities.get(task.assigneeId);
          const execution=run?.executions.find(item=>item.taskId===task.id);
          const legacy=teamMemberExecution(activity.filter(item=>item.targetMemberId===task.assigneeId));
          const { status:legacyStatus,summary }=teamCanvasNodeState({...team,plan,status:plan?.version===team.plan?.version?team.status:"discussion"},task,legacy);
          const status=run ? execution?.status ?? "pending" : legacyStatus;
          const seconds=execution?.startedAt ? Math.max(0,Math.floor((Date.parse(execution.endedAt??new Date(now).toISOString())-Date.parse(execution.startedAt))/1000)) : 0;
          return <button type="button" key={task.id} className="team-canvas-node" data-task-id={task.id} data-status={status} data-execution-id={execution?.id}
            style={{ left: `${node.x / graph.width * 100}%`, top: node.y, width: `${node.width / graph.width * 100}%`, height: node.height }}
            aria-pressed={selected === task.id} disabled={!identity?.trace}
            aria-label={t("teamConversation.showMemberTrace", { name: identity?.name ?? task.assigneeId })}
            onClick={() => { setSelected(task.id); if (identity?.trace) open({...identity.trace,...(execution ? {executionId:execution.id} : {})}); }}>
            <span className="team-canvas-node-heading"><strong title={task.brief}>{task.id} · {teamTaskCaption(task)}</strong>
              <small title={execution ? t("teamConversation.memberExecution", { state: t(`teamConversation.${status}`) }) : t("teamConversation.reportedState", { state: t(`teamConversation.${status}`) })}>{t(`teamConversation.${status}`)}</small></span>
            <small className="team-canvas-artifact" title={plan?.artifacts[task.id]}>{teamTaskArtifact(task) ?? t(summary ? "teamConversation.finalResponse" : "teamConversation.artifactDirectory")}</small>
            <span className="team-canvas-assignee"><TeamAvatar name={identity?.name ?? task.assigneeId} tone={identity?.tone} /><span>{identity?.name}</span>{execution?.startedAt && <small className="team-canvas-metrics">{t("teamConversation.metrics",{seconds,steps:execution.steps})}</small>}</span>
          </button>;
        })}
      </div>
    </TeamCanvasViewport>}
    {!!tasks.length&&<div className="team-canvas-legend"><span><i />{t("teamConversation.plannedEdge")}</span><span><i />{t("teamConversation.deliveredEdge")}</span></div>}
    {!!tasks.length && <p className="team-canvas-dependency-note">{tasks.filter(task => task.dependsOn?.length).map(task => `${task.dependsOn!.join(" + ")} → ${task.id}`).join(" · ")}</p>}
    {plan && <details className="team-canvas-plan-details"><summary>{t("teamConversation.planVersion", { version: plan.version })} · {t("teamConversation.planDetails")}</summary>
      <p>{plan.plan.goal}</p><p>{plan.plan.acceptance}</p><p>{t("teamConversation.planLegend")}</p>
      {tasks.map(task => <p key={task.id}><strong>{task.id}</strong> · {task.brief}<br />{t("teamConversation.reportedState", { state: t(`teamConversation.${task.state ?? "pending"}`) })}<br />{plan.artifacts[task.id]}</p>)}
    </details>}
    {run && <details className="team-canvas-plan-details"><summary>{t("teamConversation.taskHandoffs")}</summary><div className="team-canvas-handoffs">
      {run.handoffs.map(handoff=>{const source=run.executions.find(e=>e.id===handoff.sourceExecutionId),target=run.executions.find(e=>e.id===handoff.targetExecutionId);const identity=target?identities.get(target.assigneeId):undefined;
        return <button type="button" key={handoff.id} disabled={!identity?.trace} onClick={()=>identity?.trace&&open({...identity.trace,executionId:target?.id})}>
          {source?.taskId} → {target?.taskId} · {t(`teamConversation.${handoff.status}`)}<small> · {handoff.id.slice(0,8)}</small></button>;})}
    </div></details>}
    {!!team.activity?.length&&<details className="team-canvas-plan-details"><summary>{t("teamConversation.handoffs")}</summary>
      <div className="team-canvas-handoffs">{(team.activity ?? []).map(delivery => {
        const source = identities.get(delivery.sourceMemberId), target = identities.get(delivery.targetMemberId);
        return <button key={delivery.id} type="button" disabled={!target?.trace} onClick={() => target?.trace && open(target.trace)}>
          {source?.name} → {target?.name} · {t(`teamConversation.${delivery.status}`)}
          <small> · {t("teamConversation.metrics", { seconds: delivery.startedAt && delivery.endedAt ? Math.floor((Date.parse(delivery.endedAt) - Date.parse(delivery.startedAt)) / 1000) : 0, steps: delivery.steps })}</small>
        </button>;
      })}</div>
    </details>}
  </section>;
}
