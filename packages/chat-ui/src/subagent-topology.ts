import { delegationLifecycleKind, getToolAction, isDelegationStartTool, type DelegationLifecycleKind } from "./tool-display.js";

export type DelegationMessage = { id: string; toolName?: string; toolStatus?: string; toolResult?: unknown; content?: string };
type ActivityItem = { kind: string; message: DelegationMessage };
export type DelegationActivityItem = ActivityItem & { kind: "tool" };
export type SubagentOutcome = "running" | "completed" | "timed_out" | "aborted" | "failed" | "stopped" | "denied";
export type SubagentTiming = { startedAt?: number; completedAt?: number };
export type DelegationFailure = { code: string; message: string };
export type DelegationRosterEntry = { delegationId: string; agentName: string; status: SubagentOutcome; durationMs?: number };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
/** Delegation tools put their registry snapshot in the result's details slot. */
export function delegationPayload(message: DelegationMessage): Record<string, unknown> | null {
  const raw = message.toolResult;
  if (raw === undefined || raw === null || raw === "") return asRecord(message.content);
  const envelope = asRecord(raw);
  if (!envelope) return null;
  if (envelope.details !== undefined && envelope.details !== null) return asRecord(envelope.details);
  // A text content envelope is display text, not a registry snapshot.
  if (Array.isArray(envelope.content) && envelope.content.some(block => asRecord(block)?.type === "text")) return null;
  return envelope;
}
/**
 * Whether this row actually reached a delegate.
 *
 * A `Task` call can be rejected before the runtime spawns anything — a missing
 * `agent`, a disabled subagent pool, a refused permission. Those rows carry no
 * `delegationId`, so presenting them as subagent nodes invents an agent that
 * never existed and inflates the coordinator's delegation count.
 */
export function hasDelegationHandle(message: DelegationMessage): boolean {
  const delegationId = delegationPayload(message)?.delegationId;
  return typeof delegationId === "string" && delegationId.length > 0;
}
export function isDelegationActivityItem<T extends ActivityItem>(item: T): item is T & { kind: "tool" } {
  if (item.kind !== "tool" || !isDelegationStartTool(item.message.toolName) || getToolAction(item.message.toolName) !== "delegate") return false;
  // A call that is still spawning has no handle yet and keeps its creating
  // card; a settled call without one produced no delegate at all.
  return item.message.toolStatus === "running" || hasDelegationHandle(item.message);
}
const statuses = new Set<SubagentOutcome>(["running", "completed", "timed_out", "aborted", "failed", "stopped"]);
function statusOf(value: unknown): SubagentOutcome | null {
  return statuses.has(value as SubagentOutcome) ? value as SubagentOutcome : null;
}
function stoppedStatus(value: unknown): SubagentOutcome {
  const status = statusOf(value);
  return !status || status === "running" ? "stopped" : status;
}
function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function entries(payload: Record<string, unknown>, key: string): unknown[] {
  return Array.isArray(payload[key]) ? payload[key] : [];
}
// Parent-turn liveness is accepted for compatibility, not as child lifecycle evidence.
export function collectDelegationStatuses(items: readonly ActivityItem[], _options?: { turnLive?: boolean }): ReadonlyMap<string, SubagentOutcome> {
  const result = new Map<string, SubagentOutcome>();
  for (const item of items) {
    if (item.kind !== "tool" || isDelegationActivityItem(item)) continue;
    const payload = delegationPayload(item.message);
    if (!payload) continue;
    for (const key of ["delegations", "stopped"]) for (const value of entries(payload, key)) {
      const entry = asRecord(value), id = entry?.delegationId;
      const status = key === "stopped" ? stoppedStatus(entry?.status) : statusOf(entry?.status);
      // A delegation id never returns to running; resume creates a new id.
      if (typeof id === "string" && id && status && (status !== "running" || !result.has(id))) result.set(id, status);
    }
  }
  // A refreshed terminal Task snapshot outranks an older lifecycle snapshot.
  for (const item of items) {
    if (!isDelegationActivityItem(item)) continue;
    const id = delegationPayload(item.message)?.delegationId, status = subagentOutcome(item.message);
    if (typeof id === "string" && id && status !== "running") result.set(id, status);
  }
  return result;
}
export function collectDelegationTimings(items: readonly ActivityItem[]): ReadonlyMap<string, SubagentTiming> {
  const result = new Map<string, SubagentTiming>();
  const add = (value: unknown) => {
    const entry = asRecord(value), id = entry?.delegationId;
    if (typeof id !== "string" || !id) return;
    const startedAt = timestamp(entry?.startedAt), completedAt = timestamp(entry?.completedAt);
    if (startedAt === undefined && completedAt === undefined) return;
    result.set(id, { ...result.get(id), ...(startedAt !== undefined ? { startedAt } : {}), ...(completedAt !== undefined ? { completedAt } : {}) });
  };
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const payload = delegationPayload(item.message);
    if (!payload) continue;
    if (isDelegationActivityItem(item)) add(payload);
    for (const entry of [...entries(payload, "delegations"), ...entries(payload, "stopped")]) add(entry);
  }
  return result;
}
export function delegationTimingBounds(items: readonly DelegationActivityItem[], timings: ReadonlyMap<string, SubagentTiming>): SubagentTiming {
  let startedAt: number | undefined, completedAt: number | undefined, pending = false;
  for (const item of items) {
    const payload = delegationPayload(item.message), id = payload?.delegationId;
    if (typeof id !== "string" || !id) continue;
    const timing = timings.get(id), start = timing?.startedAt ?? timestamp(payload?.startedAt), end = timing?.completedAt ?? timestamp(payload?.completedAt);
    if (start !== undefined) startedAt = startedAt === undefined ? start : Math.min(startedAt, start);
    if (end === undefined) pending = true;
    else completedAt = completedAt === undefined ? end : Math.max(completedAt, end);
  }
  return { ...(startedAt !== undefined ? { startedAt } : {}), ...(!pending && completedAt !== undefined ? { completedAt } : {}) };
}
function failureOf(value: unknown): DelegationFailure | null {
  const error = asRecord(asRecord(value)?.error);
  if (!error) return null;
  const code = typeof error.code === "string" ? error.code.trim() : "", message = typeof error.message === "string" ? error.message.trim() : "";
  return code || message ? { code, message } : null;
}
export function collectDelegationFailures(items: readonly ActivityItem[]): ReadonlyMap<string, DelegationFailure> {
  const result = new Map<string, DelegationFailure>();
  const add = (value: unknown) => {
    const entry = asRecord(value), id = entry?.delegationId, failure = failureOf(value);
    if (typeof id === "string" && id && failure) result.set(id, failure);
  };
  for (const item of items) {
    if (item.kind !== "tool" || isDelegationActivityItem(item)) continue;
    const payload = delegationPayload(item.message);
    if (payload) for (const entry of [...entries(payload, "delegations"), ...entries(payload, "stopped")]) add(entry);
  }
  for (const item of items) if (isDelegationActivityItem(item)) add(delegationPayload(item.message));
  return result;
}
export function delegationRoster(message: DelegationMessage): DelegationRosterEntry[] {
  if (!delegationLifecycleKind(message.toolName)) return [];
  const payload = delegationPayload(message);
  if (!payload) return [];
  const roster: DelegationRosterEntry[] = [];
  for (const key of ["delegations", "stopped"]) for (const value of entries(payload, key)) {
    const entry = asRecord(value), id = entry?.delegationId;
    if (typeof id !== "string" || !id) continue;
    const start = timestamp(entry?.startedAt), end = timestamp(entry?.completedAt);
    roster.push({ delegationId: id, agentName: typeof entry?.agent === "string" ? entry.agent : "", status: key === "stopped" ? stoppedStatus(entry?.status) : statusOf(entry?.status) ?? "running", ...(start !== undefined && end !== undefined ? { durationMs: Math.max(0, end - start) } : {}) });
  }
  return roster;
}
export function delegationRosterSummary(roster: readonly DelegationRosterEntry[], displayName: (name: string) => string = name => name): string {
  const counts = new Map<string, number>();
  for (const entry of roster) if (entry.agentName) counts.set(entry.agentName, (counts.get(entry.agentName) ?? 0) + 1);
  return [...counts].map(([name, count]) => count > 1 ? `${displayName(name)} ×${count}` : displayName(name)).join(", ");
}
export function delegationRosterOutcome(roster: readonly DelegationRosterEntry[]): SubagentOutcome | null {
  if (!roster.length) return null;
  if (roster.some(entry => entry.status === "running")) return "running";
  return roster.find(entry => entry.status === "failed" || entry.status === "denied")?.status ?? roster.find(entry => entry.status !== "completed")?.status ?? "completed";
}
/**
 * A wait the runtime interrupted instead of letting it settle on its own.
 *
 * Stopping a turn aborts the wait that was holding the turn open, and the
 * runtime still has to hand the model a result, so it reports the wait as
 * `interrupted`. That is a cancelled wait, not an answer to a question about
 * the delegates: it belongs with the pending waits the purple indicator owns,
 * otherwise a Stop leaves behind a row claiming an inquiry nobody made.
 */
export function interruptedWait(message: DelegationMessage): boolean {
  if (lifecycleKindOf(message) !== "wait") return false;
  const payload = delegationPayload(message);
  return payload?.status === "interrupted";
}
export function lifecycleKindOf(message: DelegationMessage): DelegationLifecycleKind | null { return delegationLifecycleKind(message.toolName); }
export function subagentOutcome(message: DelegationMessage, known?: ReadonlyMap<string, SubagentOutcome>): SubagentOutcome {
  const payload = delegationPayload(message), id = payload?.delegationId;
  const settled = typeof id === "string" ? known?.get(id) : undefined;
  if (settled) return settled;
  const status = statusOf(payload?.status);
  if (status && status !== "running") return status;
  // Recovery may fail a Task transport while retaining its last running payload.
  if (message.toolStatus === "error") return "failed";
  if (message.toolStatus === "denied") return "denied";
  if (status === "running" || message.toolStatus === "running") return "running";
  return "completed";
}
export function delegationIsCreating(message: DelegationMessage): boolean {
  return message.toolStatus === "running" && typeof delegationPayload(message)?.delegationId !== "string";
}
export function summarizeSubagentActivity(items: readonly DelegationActivityItem[], known?: ReadonlyMap<string, SubagentOutcome>) {
  const outcomes = items.map(item => subagentOutcome(item.message, known));
  return { total: outcomes.length, finished: outcomes.filter(value => value !== "running").length, running: outcomes.filter(value => value === "running").length, issues: outcomes.filter(value => value === "failed" || value === "denied").length, warnings: outcomes.filter(value => value === "timed_out" || value === "aborted" || value === "stopped").length };
}
