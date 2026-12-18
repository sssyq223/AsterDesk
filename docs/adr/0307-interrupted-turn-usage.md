# ADR 0307: Interrupted turn usage

Accepted on 2026-12-18. Amends ADR 0171 and D331.

## Context

A permission prompt can outlive a session. A crash after a tool request
left the assistant usage in the transcript but zero counters on the aborted
turn. A replacement response can also hide a paid attempt.

## Decision

Use the existing turn columns as a running checkpoint when indexing terminal
parent assistant rows. Preserve the authoritative endTurn totals when supplied.
Include positive interrupted spend in Host history. Report discarded draft
usage separately at turn end so the final message retains its own usage.

## Consequences

The Host count can exceed the completed-only plugin count. No schema,
permission or plugin API change is needed. Earlier missing counters remain
unknown. A full historical scan would impose unbounded transcript I/O and
would not recover absent provider receipts. Checkpoints cannot account for
unreported usage or deltas lost before settlement.
