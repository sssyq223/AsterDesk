import { canAcceptAssistantTask, type AssistantReminder, type AssistantTaskView } from "@asterdesk/shared";

const statusViews = ["tasks", "reports", "pending", "proposals", "projects"] as const;
type StatusView = typeof statusViews[number];
type Window = { offset: number; limit: number };

function windowOf(raw: Record<string, unknown>): Window {
  const { offset = 0, limit = 5 } = raw;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 100000 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10) throw Error("Invalid page");
  return { offset, limit };
}

export function page<T>({ offset, limit }: Window, rows: T[]) {
  const hasMore = offset + limit < rows.length;
  return { items: rows.slice(offset, offset + limit), hasMore, nextOffset: hasMore ? offset + limit : null };
}

export function parseStatus(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid status query");
  const query = raw as Record<string, unknown>;
  const { view, countOnly = false, sessionQuery, projectPath, taskId, timeline = false } = query;
  const fields = Object.keys(query);
  const invalid = () => new Error("Choose one status source");
  if (typeof countOnly !== "boolean" || (view !== undefined && !statusViews.some(key => key === view))) throw invalid();
  if (typeof timeline !== "boolean") throw invalid();
  const taskFields = timeline ? ["taskId", "timeline", "offset", "limit"] : ["taskId", "timeline"];
  const allowed = taskId !== undefined ? taskFields : sessionQuery !== undefined ? ["sessionQuery", "offset"]
    : projectPath !== undefined ? ["projectPath", "offset", "limit"] : countOnly ? ["view", "countOnly"]
    : ["view", "countOnly", "offset", "limit"];
  if (fields.some(key => !allowed.includes(key))) throw invalid();
  if (taskId !== undefined && (typeof taskId !== "string" || !taskId.trim() || taskId.length > 80)) throw invalid();
  if (sessionQuery !== undefined && (typeof sessionQuery !== "string" || sessionQuery.length > 256)) throw invalid();
  if (projectPath !== undefined && (typeof projectPath !== "string" || !projectPath.trim() || projectPath.length > 4096)) throw invalid();
  return { ...windowOf(query), countOnly, taskId, timeline, sessionQuery, projectPath, view: (view ?? "tasks") as StatusView };
}

export type TaskLookup = Pick<ReturnType<typeof parseStatus>, "taskId" | "timeline" | "countOnly" | "offset" | "limit">;
type State = AssistantTaskView["state"];

function taskStatus(task: AssistantTaskView, detail = false) {
  const { id, title, projectPath, updatedAt, state, phase, independentReview, reason, receipt } = task;
  const { sourceSessionId, createdAt, attempt } = task;
  const last = task.events.at(-1);
  const lastTransitionAt = last?.state === state && Number.isFinite(last.at) ? last.at : undefined;
  const canAccept = canAcceptAssistantTask(task), userAccepted = state === "completed";
  // The generic summary can still belong to the executor during review.
  const summary = detail && receipt && (canAccept || userAccepted)
    ? (phase === "review" ? task.reviewSummary : task.workSummary) : undefined;
  return {
    id, title, projectPath, updatedAt, state, phase, independentReview: independentReview ?? true,
    ...(task.startAt !== undefined ? { startAt: task.startAt } : {}),
    ...(task.recurrence ? { recurrence: task.recurrence } : {}),
    ...(task.occurrence !== undefined ? { occurrence: task.occurrence } : {}),
    ...(task.initialSessionId ? { targetSessionId: task.initialSessionId } : {}),
    ...(task.directMessage ? { directMessage: true } : {}),
    ...(!task.initialSessionId && task.modelKey ? { modelKey: task.modelKey } : {}),
    ...(!task.initialSessionId && task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
    ...(task.permissionCeiling ? { permissionCeiling: task.permissionCeiling } : {}),
    reason: reason?.slice(0, 400), canAccept, userAccepted,
    ...(detail && {
      sourceSessionId, createdAt, lastTransitionAt, attempt,
      receipt: receipt && { sessionId: receipt.sessionId, messageId: receipt.messageId },
    }),
    ...(summary !== undefined && {
      summary: summary.slice(0, 800), summarySource: phase === "review" ? "reviewer" : "worker",
    }),
    ...(((reason?.length ?? 0) > 400 || (summary?.length ?? 0) > 800) && { truncated: true }),
  };
}

function taskTimeline(task: AssistantTaskView, window: Window, states: ReadonlySet<State>) {
  const { items, ...pagination } = page(window, task.events);
  const first = task.events[0], last = task.events.at(-1);
  // Legacy ledgers do not record every receipt or even a complete timeline.
  // Keep stored order and page offsets when skipping an unusable entry.
  const events = items.flatMap(event => {
    if (!event || !Number.isFinite(event.at) || !states.has(event.state) || typeof event.note !== "string") return [];
    return [{ at: event.at, state: event.state, note: event.note.slice(0, 400), ...(event.note.length > 400 && { truncated: true }) }];
  });
  const hasKnownGaps = events.length !== items.length || (first?.state !== "pending" && first?.state !== "scheduled") ||
    first.at !== task.createdAt || last?.state !== task.state || !Number.isFinite(last.at);
  return { scope: "recorded_transitions_only", events, hasKnownGaps, ...pagination };
}

function priority({ state }: AssistantTaskView) {
  if (state === "needs_confirmation") return 0;
  return state === "completed" || state === "cancelled" ? 2 : 1;
}

/** Project under the owner's lock. Only selected fields leave the ledger. */
export function readTaskStatus(rows: readonly AssistantTaskView[], source: string, query: TaskLookup, states: ReadonlySet<State>) {
  if (query.taskId) {
    const row = rows.find(task => task.sourceSessionId === source && task.id === query.taskId);
    if (!row) return { task: null };
    return { task: taskStatus(row, true), ...(query.timeline && { timeline: taskTimeline(row, query, states) }) };
  }
  const own = rows.filter(task => task.sourceSessionId === source);
  if (query.countOnly) return { count: own.length };
  const byState: Partial<Record<State, number>> = {};
  for (const { state } of own) byState[state] = (byState[state] ?? 0) + 1;
  own.sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
  const { items, ...pagination } = page(query, own);
  return { tasks: items.map(task => taskStatus(task)), byState, ...pagination };
}

function formatLocalWithWeekday(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(d);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)} (${weekday})`;
}

export function scheduleStatus(row: AssistantReminder, detail = false) {
  const { id, revision, dueAt, state, text, reportTarget, recurrence, deliveredAt } = row;
  return { id, revision, dueAt, dueAtLocal: formatLocalWithWeekday(dueAt), state, reportTarget, ...(recurrence ? { recurrence } : {}), deliveredAt,
    ...(detail || text.length <= 160 ? { text } : { text: text.slice(0, 160), truncated: true }) };
}

export function reminderRead(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const query = raw as Record<string, unknown>;
  const { action, id } = query;
  if (action !== "get" && action !== "clock" && action !== "count" && action !== "list") return;
  const allowed = action === "get" ? ["action", "id"] : action === "list" ? ["action", "limit", "offset"] : ["action"];
  if (Object.keys(query).some(key => !allowed.includes(key)) ||
      (action === "get" && (typeof id !== "string" || !id.trim() || id.length > 256))) throw Error("Invalid reminder lookup");
  return { action, id, ...windowOf(query) };
}
