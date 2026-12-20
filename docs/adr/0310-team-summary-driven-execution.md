# ADR 0310: Team summary driven execution

- Status: Accepted for implementation
- Date: 2026-12-20
- Amends: ADR 0306, ADR 0308, ADR 0309

## Context

A Team Conversation can collect useful member analysis for a user request that
also asks for implementation or execution. Requiring a second plan publication
or a renderer action after the discussion leaves a gap between the agreed work
and its execution, and allows the displayed summary to diverge from the work
that starts.

Analysis-only questions still need a concise discussion summary without creating
work. The existing summary publication also needs to remain compatible with
clients that do not send a plan.

## Decision

The Leader classifies the original human request after reviewing member replies.
For analysis-only requests it calls `publishSummary` with summary text only. For
actual implementation or execution requests it calls `publishSummary` once with
both the final summary and a complete structured `plan` containing `goal`,
`acceptance`, `leaderId`, and one task per required work item. Each task names an
assignee, brief, dependencies, and state.

Host-core handles a plan-bearing `team.summary.publish` in one SQLite
transaction. It validates the active Leader turn, rejects pre-existing pending
member work, creates the tracked plan revision, execution run, entry dispatches,
and summary entry, then commits them together. A stable idempotency key replays
the same revision, dispatches, and summary without creating another dispatch or
requiring a UI click. Summary-only calls retain their existing idempotent path.

The Electron and plugin layers pass the structured plan, expected version, and
idempotency key through the authenticated sender context. The plugin manifest and
runtime guidance make plan-bearing summary publication the contract for actual
work and summary-only publication the contract for analysis.

## Consequences

The discussion completion path directly starts authorized tracked work while
keeping Host persistence and execution ownership in Rust. The renderer does not
need a new approval or click gate. Plan publication conflicts and pending member
work remain visible errors, and the Leader must provide a complete plan before
work can start. Existing summary-only callers remain compatible.

## Validation

Coverage includes plan-bearing summary publication, rejection while earlier
member work is pending, atomic summary and execution records, idempotent retry,
summary-only compatibility, authenticated RPC parameter forwarding, and runtime
guidance for analysis-only versus actual-work requests.
