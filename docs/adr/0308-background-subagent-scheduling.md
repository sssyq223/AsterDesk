# ADR 0308: Independent background subagent scheduling

- Status: Accepted for implementation
- Date: 2026-12-26
- Deciders: AsterDesk core
- Related: [ADR 0062](0062-bounded-subagents-behind-a-task-tool.md) ·
  [ADR 0089](0089-proactive-background-subagent-delegation.md) ·
  [ADR 0166](0166-parent-judged-subagent-lifetime.md) ·
  [ADR 0279](0279-resumable-subagent-delegations.md) ·
  [03-runtime/02-agent-runtime.md](../spec/03-runtime/02-agent-runtime.md) §5f.4
- Amends: ADR 0089 and ADR 0166 lifecycle/stop rules. Existing `Task`,
  `TaskWait`, `TaskList`, `TaskStop`, resume and permission contracts stay.

## Context

Previously a parent turn was kept open until every delegate finished, and a
user Stop aborted the delegates of the stopped turn. That made background work
fragile: closing the parent turn naturally always blocked it, a Stop threw away
work the user only wanted to pause, and no independent mechanism could wake a
session after the parent had settled.

## Decision

A session-level `SubagentScheduler` owns one delegation ledger per sidecar
session and survives parent turns and idle-runtime replacement. It derives a
single ready state and opaque continuation token from settled, undelivered
reports. Report text never crosses into Electron main; only the token does.

Three delivery rules apply:

1. While the parent turn runs, reports settled before its next model request
   are appended to that request as marked untrusted subagent data. Reports
   already present at the terminal event extend the same run.
2. When the parent turn ends naturally, delegates keep running. Once reports
   are pending and the session is idle, the sidecar emits
   `subagent.deliveriesReady`. Electron main checks session identity and busy
   state, then starts a managed turn with a fixed neutral prompt and the current
   token. Reports completing together are delivered together.
3. A user Stop pauses automatic wakeups while leaving delegates alive. A
   finished report stays pending and is attached once to the next real user
   message in the same session.

Starting a turn or cancelling a wakeup invalidates the previous token; a stale
token fails with `SUBAGENT_CONTINUATION_STALE`. Electron main marks real user
prompts through private object identity, so serialized callers cannot claim a
continuation. `agent.pendingSubagentReports` returns `{ ready: false, token: "" }`
without spawning a worker when no live sidecar exists.

`TaskSend(delegationId, message)` queues one bounded steering message into a
still-running delegate. Its receipt confirms queueing only; resume remains the
way to continue a finished chain. `TaskWait` keeps its explicit-wait contract,
and a report already included there is marked delivered and not auto-delivered
again.

## Consequences

- `getStatus().isRunning` describes parent work only; `runningSubagents`,
  `runningDelegationIds` and `subagent.status` expose background work.
- A parent Stop or settlement clears only root pending approvals. Running
  delegates keep their permission scope, approvals, tool rows and usage
  attribution to the original turn; late Task snapshots and delegate events may
  update their original cards after the parent settles.
- Plugin per-turn model context receives only the real last user message;
  injected subagent reports are appended after plugin projection.
- Idle runtime release keeps a worker that owns live delegates or undelivered
  reports.
- The managed scheduling loop lives in the desktop host (coordinator plus
  trusted sidecar RPCs) rather than in a plugin, model polling, or a second
  ledger. Cross-session collaboration keeps using `SessionTask`.
