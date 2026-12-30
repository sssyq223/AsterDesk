# ADR: Persistent Plan and Goal task ownership

- Status: Accepted
- Date: 2026-12-28
- Extends: [ADR 0053](0053-plan-checkpoint-artifact-and-execution-epoch.md)
- Storage schema: v37

## Context

Plan and Goal already reject a second pending approval or active execution.
Their process-epoch fence interrupts work safely after restart, but an
interrupted attempt does not retain durable ownership of the session's task.
The user needs to resume or cancel that task explicitly without losing old
approvals, artifacts, Goal progress, or independent background delegates.

## Decision

Host-core owns one unreleased `plan_task_slots` row per session. Task identity
outlives individual approval and execution attempts. Its phases are `planning`,
`awaiting_approval`, `queued`, `running`, and `interrupted`. Only completion or
explicit cancellation releases ownership. Stop, failure, expiration, and restart
must not turn interruption into completion or silently free the slot.

A task action names its session, task ID, and positive version. Host-core checks
ownership and idle state transactionally; Main uses the existing session
admission lock. Resume of approved interrupted work validates the original
artifact and current permission mode and creates fresh proposal and execution
IDs. The original approval and interrupted attempt remain historical rows.
Existing expert admission and execution dispatch remain authoritative. An
unapproved task returns to planning and must pass the existing approval flow;
it never gains permission from Resume. Goal completion still requires the
durable completion audit. Late callbacks for an old execution cannot release or
complete a newer attempt.

`plans.pending` and `plans.changed` project the slot. An explicit `null` means
ownership has been released; an omitted field preserves compatibility with
older producers. New `plans.resumeTask` and `plans.cancelTask` methods do not
replace approval APIs. The renderer hydrates from Host state and exposes
Continue/Cancel without owning durable task state.

The additive migration backs up the database before backfilling currently
planning, pending, queued, or running work. It does not archive approvals, abandon
Goals, or revive historical interrupted tasks. Conflicting live records fail
migration with a diagnostic and retained backup rather than choosing one and
losing the others. Normal startup still interrupts work from a previous process;
its task ownership survives, and no provider or tool work is replayed.

Ordinary Agent conversations and background Task delegates keep their existing
lifecycle. An interrupted Plan/Goal blocks a second Plan/Goal, not ordinary chat.
Cancelling the task does not stop independent delegates or discard their reports.

## Consequences

- Users can recover an interrupted task without bypassing approval or permissions.
- Historical artifacts, proposals, attempts, and Goal audit records remain intact.
- A permission change can block Resume instead of restoring an older grant.
- Migration conflicts require repair; destructive automatic selection is rejected.
- Database downgrade is not supported; migration backups retain the prior schema.

## Verification

Rust tests cover migration rollback/backups and task state transitions. Renderer
component/store tests cover hydration, stale responses, Continue/Cancel, and mode
selection. `apps/desktop/test/task-slot-host-flow.test.mjs` exercises real Host RPC,
registered Main actions, and the existing execution dispatcher with only the
provider/sidecar boundary replaced by a fixture.
