import type { TeamConversation } from "@asterdesk/shared";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { teamIdentities, teamMemberExecution } from "./team-conversation-actions";
import { layoutTeamCanvas, teamTaskArtifact, teamTaskCaption, teamCanvasNodeState } from "./team-canvas-layout";
import { TeamAvatar } from "./TeamAvatar";
import { useAppStore } from "../stores/app-store";

export function TeamCanvas({ team }: { team: TeamConversation | null }) {
  const { t } = useTranslation();
  const open = useAppStore(state => state.openTeamMemberTrace);
  const [selected, setSelected] = useState<string>();
  const marker = useId();
  if (!team) return <p>{t("teamConversation.loading")}</p>;
  const identities = teamIdentities(team);
  const plan = team.plan;
  const tasks = plan?.plan.tasks ?? [];
  const roots = new Set((team.activity ?? []).filter(item => plan?.dispatchIds.includes(item.id)).map(item => item.roundId));
  const activity = (team.activity ?? []).filter(item => roots.has(item.roundId));
  const graph = layoutTeamCanvas(tasks, activity, plan?.dispatchIds ?? []);
  return <section className="team-canvas" data-testid="team-canvas">
    <header className="team-canvas-heading"><h3>{t("teamConversation.canvas")}</h3><small>{t("teamConversation.nodeHint")}</small></header>
    <p className="team-canvas-goal" title={plan?.plan.goal}>{plan?.plan.goal ?? t("teamConversation.noPlan")}</p>
    {!!tasks.length && <div className="team-canvas-viewport">
      <div className="team-canvas-graph" style={{ height: graph.height, minWidth: graph.minWidth }}>
        <svg viewBox={`0 0 ${graph.width} ${graph.height}`} preserveAspectRatio="none" aria-label={t("teamConversation.dependencies")}>
          <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7 Z" fill="context-stroke" /></marker></defs>
          {graph.edges.map(edge => <path key={`${edge.from}:${edge.to}`} d={edge.path}
            data-edge={`${edge.from}:${edge.to}`} data-delivered={edge.delivered}
            className="team-canvas-edge" markerEnd={`url(#${marker})`} />)}
        </svg>
        {graph.nodes.map(node => {
          const { task } = node;
          const identity = identities.get(task.assigneeId);
          const execution = teamMemberExecution(activity.filter(item => item.targetMemberId === task.assigneeId));
          const { status, summary } = teamCanvasNodeState(team, task, execution);
          return <button type="button" key={task.id} className="team-canvas-node" data-task-id={task.id} data-status={status}
            style={{ left: `${node.x / graph.width * 100}%`, top: node.y, width: `${node.width / graph.width * 100}%`, height: node.height }}
            aria-pressed={selected === task.id} disabled={!identity?.trace}
            aria-label={t("teamConversation.showMemberTrace", { name: identity?.name ?? task.assigneeId })}
            onClick={() => { setSelected(task.id); if (identity?.trace) open(identity.trace); }}>
            <span className="team-canvas-node-heading"><strong title={task.brief}>{task.id} · {teamTaskCaption(task)}</strong>
              <small title={execution ? t("teamConversation.memberExecution", { state: t(`teamConversation.${status}`) }) : t("teamConversation.reportedState", { state: t(`teamConversation.${status}`) })}>{t(`teamConversation.${status}`)}</small></span>
            <small className="team-canvas-artifact" title={plan?.artifacts[task.id]}>{teamTaskArtifact(task) ?? t(summary ? "teamConversation.finalResponse" : "teamConversation.artifactDirectory")}</small>
            <span className="team-canvas-assignee"><TeamAvatar name={identity?.name ?? task.assigneeId} tone={identity?.tone} /><span>{identity?.name}</span></span>
          </button>;
        })}
      </div>
    </div>}
    <div className="team-canvas-legend"><span><i />{t("teamConversation.plannedEdge")}</span><span><i />{t("teamConversation.deliveredEdge")}</span></div>
    {!!tasks.length && <p className="team-canvas-dependency-note">{tasks.filter(task => task.dependsOn?.length).map(task => `${task.dependsOn!.join(" + ")} → ${task.id}`).join(" · ")}</p>}
    {plan && <details className="team-canvas-plan-details"><summary>{t("teamConversation.planVersion", { version: plan.version })} · {t("teamConversation.planDetails")}</summary>
      <p>{plan.plan.goal}</p><p>{plan.plan.acceptance}</p><p>{t("teamConversation.planLegend")}</p>
      {tasks.map(task => <p key={task.id}><strong>{task.id}</strong> · {task.brief}<br />{t("teamConversation.reportedState", { state: t(`teamConversation.${task.state ?? "pending"}`) })}<br />{plan.artifacts[task.id]}</p>)}
    </details>}
    <details className="team-canvas-plan-details"><summary>{t("teamConversation.handoffs")}</summary>
      <div className="team-canvas-handoffs">{(team.activity ?? []).map(delivery => {
        const source = identities.get(delivery.sourceMemberId), target = identities.get(delivery.targetMemberId);
        return <button key={delivery.id} type="button" disabled={!target?.trace} onClick={() => target?.trace && open(target.trace)}>
          {source?.name} → {target?.name} · {t(`teamConversation.${delivery.status}`)}
          <small> · {t("teamConversation.metrics", { seconds: delivery.startedAt && delivery.endedAt ? Math.floor((Date.parse(delivery.endedAt) - Date.parse(delivery.startedAt)) / 1000) : 0, steps: delivery.steps })}</small>
        </button>;
      })}</div>
    </details>
  </section>;
}
