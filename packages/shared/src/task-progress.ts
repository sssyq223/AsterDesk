import type { UiMessage } from "./types/messages.js";
import type { PluginSummary } from "./types/plugins.js";
import { isActiveInProject } from "./activation.js";

export const TASK_PROGRESS_PLUGIN_ID = "pi.task-progress";
/** Only the application-shipped capability can enable the host-owned tool. */
export function isTaskProgressEnabled(
  plugins: readonly Pick<PluginSummary, "id" | "enabled" | "bundled" | "source" | "scope">[],
  projectPath?: string | null,
): boolean {
  return plugins.some(plugin => plugin.id === TASK_PROGRESS_PLUGIN_ID &&
    plugin.bundled === true && plugin.source === "builtin" && isActiveInProject(plugin, projectPath));
}

export const TASK_PROGRESS_TOOL_NAME = "UpdateProgress";
export type TaskProgressStepStatus = "pending" | "in_progress" | "completed" | "blocked";
export type TaskProgressStatus = "active" | "blocked" | "completed" | "cancelled";
export type TaskProgressStep = { id: string; label: string; status: TaskProgressStepStatus };
export type TaskProgressSnapshot = {
  kind: "task_progress";
  version: 1;
  taskId: string;
  title: string;
  status: TaskProgressStatus;
  steps: TaskProgressStep[];
  reason?: string;
  updatedAt: string;
};

const stepStatuses = new Set<string>(["pending", "in_progress", "completed", "blocked"]);
const taskStatuses = new Set<string>(["active", "blocked", "completed", "cancelled"]);
const updateKeys = new Set(["taskId", "title", "steps", "status", "reason", "newTask"]);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new Error(`${name} must be non-empty text of at most ${max} characters.`);
  }
  return value.trim();
}
function readSteps(value: unknown): TaskProgressStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    throw new Error("Progress requires between 1 and 16 stages.");
  }
  const seen = new Set<string>();
  const steps = value.map((entry: unknown): TaskProgressStep => {
    if (!record(entry) || typeof entry.status !== "string" || !stepStatuses.has(entry.status)) {
      throw new Error("Invalid stage status.");
    }
    const id = text(entry.id, "Stage ID", 100);
    if (seen.has(id)) throw new Error("Stage IDs must be unique.");
    seen.add(id);
    return { id, label: text(entry.label, "Stage label", 200), status: entry.status as TaskProgressStepStatus };
  });
  if (steps.filter((step) => step.status === "in_progress").length > 1) {
    throw new Error("Only one stage can be in progress.");
  }
  return steps;
}
function validateState(snapshot: TaskProgressSnapshot): TaskProgressSnapshot {
  const blocked = snapshot.steps.some((step) => step.status === "blocked");
  if (snapshot.status === "completed" && snapshot.steps.some((step) => step.status !== "completed")) {
    throw new Error("Complete every stage before completing the task.");
  }
  if ((snapshot.status === "blocked" || snapshot.status === "cancelled") && !snapshot.reason) {
    throw new Error("A blocked or cancelled task requires a reason.");
  }
  if (snapshot.status === "active" && blocked) {
    throw new Error("A blocked stage requires blocked task status.");
  }
  return snapshot;
}

/** Parse only versioned, validated tool snapshots. Never trust arbitrary transcript text. */
export function parseTaskProgressSnapshot(value: unknown): TaskProgressSnapshot | null {
  try {
    const data: unknown = typeof value === "string" ? JSON.parse(value) : value;
    if (!record(data) || data.kind !== "task_progress" || data.version !== 1
      || typeof data.status !== "string" || !taskStatuses.has(data.status)
      || typeof data.updatedAt !== "string" || !Number.isFinite(Date.parse(data.updatedAt))) return null;
    return validateState({
      kind: "task_progress", version: 1,
      taskId: text(data.taskId, "Task ID", 100), title: text(data.title, "Title", 200),
      status: data.status as TaskProgressStatus, steps: readSteps(data.steps),
      ...(data.reason === undefined ? {} : { reason: text(data.reason, "Reason", 1000) }),
      updatedAt: data.updatedAt,
    });
  } catch {
    return null;
  }
}
/** Parse every validated progress snapshot in a successful tool result, preserving receipt order. */
export function parseTaskProgressSnapshots(value: unknown): TaskProgressSnapshot[] {
  if (!record(value)) {
    const snapshot = parseTaskProgressSnapshot(value);
    return snapshot ? [snapshot] : [];
  }
  const details = parseTaskProgressSnapshot(value.details);
  if (details) return [details];
  const direct = parseTaskProgressSnapshot(value);
  if (direct) return [direct];
  if (!Array.isArray(value.content)) return [];
  return value.content.flatMap((part): TaskProgressSnapshot[] =>
    record(part) && part.type === "text" ? parseTaskProgressSnapshots(part.text) : []);
}

/** Fold ordered, successfully persisted tool results; calls and failed/partial results are not state. */
export function latestTaskProgress(messages: readonly UiMessage[]): TaskProgressSnapshot | null {
  let latest: TaskProgressSnapshot | null = null;
  for (const message of messages) {
    if (message.role !== "tool" || message.toolName !== TASK_PROGRESS_TOOL_NAME
      || message.toolStatus !== "success" || message.isError || message.parentToolCallId
      || message.status === "error" || message.status === "aborted" || message.status === "streaming") continue;
    const snapshot = parseTaskProgressSnapshots(message.toolResult).at(-1);
    if (snapshot) latest = snapshot;
  }
  return latest;
}

/**
 * Self-contained predicate shared by desktop and mobile transcripts (including
 * serialized `.toString()` injection in `@asterdesk/remote-web`). Keep failed
 * or malformed `UpdateProgress` tool rows inspectable and counted as steps;
 * exclude running and valid successful receipts, which belong to dedicated UI.
 */
export function isHiddenTaskProgressTool(message: {
  role?: string;
  parentToolCallId?: string;
  toolName?: string;
  toolStatus?: string;
  toolResult?: unknown;
  isError?: boolean;
  status?: string;
}): boolean {
  if (message.role !== "tool" || message.parentToolCallId || message.toolName !== "UpdateProgress") return false;
  if (message.isError) return false;
  if (message.toolStatus === "running") return true;
  if (message.toolStatus !== "success" || message.status === "error" || message.status === "aborted" || message.status === "streaming") return false;
  const validSnapshot = (candidate: unknown): boolean => {
    let data: unknown = candidate;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch { return false; }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const obj = data as Record<string, unknown>;
    if (obj.kind !== "task_progress" || obj.version !== 1) return false;
    const status = obj.status;
    if (status !== "active" && status !== "blocked" && status !== "completed" && status !== "cancelled") return false;
    if (typeof obj.updatedAt !== "string" || !Number.isFinite(Date.parse(obj.updatedAt))) return false;
    if (typeof obj.taskId !== "string" || !obj.taskId.trim() || obj.taskId.trim().length > 100) return false;
    if (typeof obj.title !== "string" || !obj.title.trim() || obj.title.trim().length > 200) return false;
    if (obj.reason !== undefined && (typeof obj.reason !== "string" || !obj.reason.trim() || obj.reason.trim().length > 1000)) return false;
    if (!Array.isArray(obj.steps) || obj.steps.length < 1 || obj.steps.length > 16) return false;
    const seen = new Set<string>();
    let inProgress = 0;
    let blocked = false;
    let allCompleted = true;
    for (const step of obj.steps) {
      if (!step || typeof step !== "object" || Array.isArray(step)) return false;
      const entry = step as Record<string, unknown>;
      const stepStatus = entry.status;
      if (stepStatus !== "pending" && stepStatus !== "in_progress" && stepStatus !== "completed" && stepStatus !== "blocked") return false;
      if (typeof entry.id !== "string" || !entry.id.trim() || entry.id.trim().length > 100 || seen.has(entry.id.trim())) return false;
      seen.add(entry.id.trim());
      if (typeof entry.label !== "string" || !entry.label.trim() || entry.label.trim().length > 200) return false;
      if (stepStatus === "in_progress") inProgress += 1;
      if (stepStatus === "blocked") blocked = true;
      if (stepStatus !== "completed") allCompleted = false;
    }
    if (inProgress > 1) return false;
    if (status === "completed" && !allCompleted) return false;
    if ((status === "blocked" || status === "cancelled") && obj.reason === undefined) return false;
    if (status === "active" && blocked) return false;
    return true;
  };
  const hasSnapshot = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return validSnapshot(value);
    const obj = value as Record<string, unknown>;
    if (validSnapshot(obj.details) || validSnapshot(obj)) return true;
    if (!Array.isArray(obj.content)) return false;
    return obj.content.some((part) =>
      Boolean(
        part &&
          typeof part === "object" &&
          !Array.isArray(part) &&
          (part as Record<string, unknown>).type === "text" &&
          hasSnapshot((part as Record<string, unknown>).text),
      ),
    );
  };
  return hasSnapshot(message.toolResult);
}

/** Apply one atomic full-stage update, preserving task identity through retries and later user turns. */
export function applyTaskProgressUpdate(
  previous: TaskProgressSnapshot | null,
  input: unknown,
  context: { taskId: string; updatedAt: string },
): TaskProgressSnapshot {
  if (!record(input) || Object.keys(input).some((key) => !updateKeys.has(key))) {
    throw new Error("Invalid task progress update.");
  }
  if (input.newTask !== undefined && typeof input.newTask !== "boolean") {
    throw new Error("newTask must be a boolean.");
  }
  const suppliedId = input.taskId === undefined ? undefined : text(input.taskId, "Task ID", 100);
  if (suppliedId && suppliedId !== previous?.taskId) throw new Error("Stale or unknown task ID; resume the current task.");
  const unfinished = previous && previous.status !== "completed" && previous.status !== "cancelled";
  const startNew = !previous || input.newTask === true || (!unfinished && !suppliedId);
  if (!startNew && !unfinished) throw new Error("A finished task cannot be reopened; create a new task.");
  if (input.newTask === true && suppliedId) throw new Error("Do not supply an old task ID when starting a new task.");
  if (input.newTask === true && unfinished && (typeof input.reason !== "string" || !input.reason.trim())) {
    throw new Error("Explain why a new independent task replaces unfinished progress.");
  }
  const base = startNew ? null : previous;
  const taskId = text(base?.taskId ?? context.taskId, "Task ID", 100);
  const title = input.title === undefined && base ? base.title : text(input.title, "Title", 200);
  const steps = input.steps === undefined && base ? base.steps.map((step) => ({ ...step })) : readSteps(input.steps);
  const status = input.status ?? base?.status ?? "active";
  if (typeof status !== "string" || !taskStatuses.has(status)) throw new Error("Invalid task status.");
  const reason = input.reason === undefined
    ? (base && status === base.status ? base.reason : undefined)
    : text(input.reason, "Reason", 1000);
  if (!Number.isFinite(Date.parse(context.updatedAt))) throw new Error("Invalid progress timestamp.");
  return validateState({
    kind: "task_progress", version: 1, taskId, title,
    status: status as TaskProgressStatus, steps,
    ...(reason === undefined ? {} : { reason }), updatedAt: context.updatedAt,
  });
}
