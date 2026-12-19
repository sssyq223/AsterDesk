# ADR 0309: Team task execution milestones

Accepted on 2026-12-18. Extends ADR 0308.

## Context

Members can own several tasks across parallel fork/join phases. Session-level
delivery timing cannot distinguish those tasks or identify their dependencies.
The canvas needs durable task identities without another executor.

## Decision

Add opt-in `trackExecution` to shared plan publication. Host allocates an
execution ID per task per revision and stores versioned runs in existing KV.
SessionTask exposes authenticated begin, finish and handoff milestones.
Existing session turns, outbox admission, permissions and dispatch budgets
remain the sole execution path. A recorded finish is not acceptance proof.

Require all dependencies to finish and explicitly hand off before admitting a
downstream execution. Create one outbox notice containing the complete upstream
batch while retaining every individual handoff. Bind the execution when its
notice is claimed.
Same-session handoffs are local records without self-messages. Flushed session
sequence watermarks give each task independent tool-step boundaries.

Use revision/execution-specific project-relative artifact directories. Keep
original transcripts and old runs. Recovery interrupts unfinished running tasks
and blocks their dependents, preserving queued ready handoffs. Replacement
rejects running work and cancels old pending work without deleting its history.

## Alternatives and consequences

Inferring tasks from member names or prose fails when owners repeat. A second
scheduler duplicates turn ownership and recovery. Explicit milestones require
model cooperation and additional calls but keep identity checks in Host.
Untracked plans retain their prior behavior. The renderer supports arbitrary
DAG levels and widths, camera navigation, revision selection and task inspection
without scheduling work.
