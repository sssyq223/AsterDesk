import type { AssistantReminder, AssistantTaskView } from "@asterdesk/shared";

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
  const { view, countOnly = false, sessionQuery, projectPath, taskId } = query;
  const fields = Object.keys(query);
  const invalid = () => new Error("Choose one status source");
  if (typeof countOnly !== "boolean" || (view !== undefined && !statusViews.some(key => key === view))) throw invalid();
  const allowed = taskId !== undefined ? ["taskId"] : sessionQuery !== undefined ? ["sessionQuery", "offset"]
    : projectPath !== undefined ? ["projectPath", "offset", "limit"] : countOnly ? ["view", "countOnly"]
    : ["view", "countOnly", "offset", "limit"];
  if (fields.some(key => !allowed.includes(key))) throw invalid();
  if (taskId !== undefined && (typeof taskId !== "string" || !taskId.trim() || taskId.length > 80)) throw invalid();
  if (sessionQuery !== undefined && (typeof sessionQuery !== "string" || sessionQuery.length > 256)) throw invalid();
  if (projectPath !== undefined && (typeof projectPath !== "string" || !projectPath.trim() || projectPath.length > 4096)) throw invalid();
  return { ...windowOf(query), countOnly, taskId, sessionQuery, projectPath, view: (view ?? "tasks") as StatusView };
}

export function taskStatus(task: AssistantTaskView, detail = false) {
  const { id, title, projectPath, updatedAt, state, phase, independentReview, reason, receipt } = task;
  return { id, title, projectPath, updatedAt, state, phase, independentReview: independentReview ?? true,
    reason: reason?.slice(0, 400), ...(detail && { receipt, summary: (task.summary ?? task.workSummary)?.slice(0, 800) }) };
}

export function scheduleStatus(row: AssistantReminder, detail = false) {
  const { id, revision, dueAt, state, text, reportTarget, deliveredAt } = row;
  return { id, revision, dueAt, state, reportTarget, deliveredAt,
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
