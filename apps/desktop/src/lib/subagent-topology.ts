// Both transcript clients use the same delegation lifecycle projection.
export {
  collectDelegationStatuses, collectDelegationTimings, collectDelegationFailures,
  delegationTimingBounds, delegationIsCreating, delegationRoster, delegationRosterOutcome,
  delegationRosterSummary, hasDelegationHandle, interruptedWait, isDelegationActivityItem, lifecycleKindOf, subagentOutcome,
  summarizeSubagentActivity,
  type SubagentOutcome, type SubagentTiming, type DelegationFailure, type DelegationRosterEntry,
} from "@asterdesk/chat-ui/transcript";
import type { AssistantActivityItem } from "./assistant-turns";
export type DelegationActivityItem = Extract<AssistantActivityItem, { kind: "tool" }>;
