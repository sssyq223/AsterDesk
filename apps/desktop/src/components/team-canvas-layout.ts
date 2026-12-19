import type { TeamConversation, TeamExecutionDelivery, TeamPlanTask, TeamTaskRun } from "@asterdesk/shared";

const NODE_HEIGHT = 112;
const ROW_GAP = 56;
const PADDING = 16;

/** Coordinates are presentation data; neither plan state nor prose proves execution. */
export function layoutTeamCanvas(
  tasks: readonly TeamPlanTask[],
  activity: readonly TeamExecutionDelivery[],
  planDispatchIds: readonly string[],
  run?: TeamTaskRun,
) {
  const ranks = new Map<string, number>();
  const rank = (id: string, visiting = new Set<string>()): number => {
    if (ranks.has(id)) return ranks.get(id)!;
    const task = tasks.find(item => item.id === id);
    if (!task || visiting.has(id)) return 0;
    const next = new Set(visiting).add(id);
    const value = Math.max(0, ...(task.dependsOn ?? []).map(parent => rank(parent, next) + 1));
    ranks.set(id, value);
    return value;
  };
  tasks.forEach(task => rank(task.id));
  const levels = [...new Set(ranks.values())].sort((a, b) => a - b);
  const maxParallel = Math.max(1, ...levels.map(level => tasks.filter(task => ranks.get(task.id) === level).length));
  const width = Math.max(560, maxParallel * 224 + PADDING * 2);
  const nodes = levels.flatMap((level, row) => {
    const peers = tasks.filter(task => ranks.get(task.id) === level);
    const nodeWidth = peers.length === 1 ? Math.min(360, width - PADDING * 2)
      : (width - PADDING * 2 - (peers.length - 1) * 16) / peers.length;
    const left = (width - peers.length * nodeWidth - (peers.length - 1) * 16) / 2;
    return peers.map((task, column) => ({ task, x: left + column * (nodeWidth + 16),
      y: PADDING + row * (NODE_HEIGHT + ROW_GAP), width: nodeWidth, height: NODE_HEIGHT }));
  });
  const edges = nodes.flatMap(target => (target.task.dependsOn ?? []).flatMap(id => {
    const source = nodes.find(node => node.task.id === id);
    if (!source) return [];
    const samePair = tasks.filter(task => task.assigneeId === target.task.assigneeId)
      .flatMap(task => (task.dependsOn ?? []).filter(parent => tasks.find(item => item.id === parent)?.assigneeId === source.task.assigneeId));
    const legacyDelivered = source.task.assigneeId !== target.task.assigneeId && samePair.length === 1 && activity.some(item =>
      !planDispatchIds.includes(item.id) && item.sourceMemberId === source.task.assigneeId &&
      item.targetMemberId === target.task.assigneeId && Boolean(item.startedAt) &&
      ["running", "completed"].includes(item.status));
    const sourceExecution=run?.executions.find(e=>e.taskId===source.task.id);
    const targetExecution=run?.executions.find(e=>e.taskId===target.task.id);
    const delivered=run ? run.handoffs.some(h=>h.sourceExecutionId===sourceExecution?.id&&h.targetExecutionId===targetExecution?.id&&["running","completed","coalesced"].includes(h.status)) : legacyDelivered;
    const sx = source.x + source.width / 2, sy = source.y + source.height;
    const tx = target.x + target.width / 2, ty = target.y;
    const middle = (sy + ty) / 2;
    return [{ from: id, to: target.task.id, delivered,
      path: `M ${sx} ${sy} C ${sx} ${middle}, ${tx} ${middle}, ${tx} ${ty - 5}` }];
  }));
  return { width, height: Math.max(0, levels.length * (NODE_HEIGHT + ROW_GAP) - ROW_GAP + PADDING * 2),
    minWidth: maxParallel > 2 ? width : 0, nodes, edges };
}

/** A compact excerpt of the original brief, never a generated task claim. */
export function teamTaskCaption(task: TeamPlanTask) {
  const outputs = [...task.brief.matchAll(/(?:写(?:入)?|生成|write|create)\s*[`"']*[\w-]+\.(?:json|md|txt|csv|html|tsx?|py)\b/giu)];
  const output = outputs.find(match => !/(?:不|勿|禁止|do not|never)\s*$/iu.test(task.brief.slice(Math.max(0, (match.index ?? 0) - 8), match.index)));
  if (output) return output[0];
  const summary = task.brief.match(/最终(?:验收|结论|汇总)|汇总|总结|publish\s+summary/iu)?.[0];
  if (summary) return summary;
  const clauses = task.brief.split(/[。；;\n]/u).map(part => part.trim()).filter(Boolean);
  const instruction = clauses.find(part => /(?:写|生成|读取|核对|复核|write|review|check)/iu.test(part));
  return Array.from(instruction ?? clauses[0] ?? task.id).slice(0, 24).join("");
}

export function teamTaskArtifact(task: TeamPlanTask) {
  return task.brief.match(/[\w-]+\.(?:json|md|txt|csv|html|tsx?|py)\b/giu)?.at(-1);
}


/** Accepted publication is proof for the terminal Leader summary node only. */
export function teamCanvasNodeState(team: TeamConversation, task: TeamPlanTask, execution?: TeamExecutionDelivery) {
  const plan = team.plan?.plan;
  const summary = Boolean(plan && task.assigneeId === plan.leaderId &&
    !plan.tasks.some(other => other.dependsOn?.includes(task.id)));
  const status = summary && team.status === "summary_complete" ? "completed"
    : execution?.status ?? task.state ?? "pending";
  return { summary, status };
}
