import type { AgentStatus } from "@asterdesk/shared";
import {
  collectDelegationStatuses as collectRecordedStatuses, delegationPayload,
  isDelegationActivityItem, subagentOutcome, type SubagentOutcome,
} from "@asterdesk/chat-ui/transcript";

// Both transcript clients use the same delegation lifecycle projection.
export {
  collectDelegationTimings, collectDelegationFailures,
  delegationTimingBounds, delegationIsCreating, delegationRoster, delegationRosterOutcome,
  delegationRosterSummary, hasDelegationHandle, interruptedWait, isDelegationActivityItem, lifecycleKindOf, subagentOutcome,
  summarizeSubagentActivity,
  type SubagentOutcome, type SubagentTiming, type DelegationFailure, type DelegationRosterEntry,
} from "@asterdesk/chat-ui/transcript";
import type { AssistantActivityItem } from "./assistant-turns";
export type DelegationActivityItem = Extract<AssistantActivityItem, { kind: "tool" }>;

type Projection = {
  turnLive?: boolean;
  sessionId?: string | null;
  status?: AgentStatus;
  recorded?: ReadonlyMap<string, SubagentOutcome>;
};

export function pendingDelegations(items: readonly AssistantActivityItem[], recorded: ReadonlyMap<string, SubagentOutcome>) {
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind !== "tool" || !isDelegationActivityItem(item) || subagentOutcome(item.message, recorded) !== "running") continue;
    const id = delegationPayload(item.message)?.delegationId;
    if (typeof id === "string" && id) ids.push(id);
  }
  return ids;
}

export function collectDelegationStatuses(items: readonly AssistantActivityItem[], options: Projection = {}) {
  const recorded = options.recorded ?? collectRecordedStatuses(items);
  const { status, sessionId } = options;
  if (!sessionId || !status || status.sessionId !== sessionId || status.isRunning !== false) return recorded;
  // The sidecar omits both fields for an empty roster. A partial list proves nothing.
  const live = new Set(status.runningDelegationIds);
  if (live.size !== (status.runningSubagents ?? 0)) return recorded;
  const result = new Map(recorded);
  for (const id of pendingDelegations(items, recorded)) {
    if (!live.has(id)) result.set(id, "aborted");
  }
  return result;
}
