# ADR: Authenticated cross-session steering

- Status: Accepted for implementation (2026-10-30)

## Context

SessionTask send always used queued admission. A message kind is semantic data,
not an admission policy. Queue draining also projected the ledger ID into the
ordinary editable user-message ID, conflicting with immutable delivery validation.
Existing human steering deliberately strips agent provenance and cannot safely
be reused without an authenticated collaboration path.

## Decision

Add optional send delivery=queue|steer, default queue. Reuse AgentHost Send Now
rather than build an assistant-specific runtime. Separate the internal collaboration
ID from the ordinary steering row ID; never submit an edit ID for queued deliveries.
The host ledger validates target, active turn, content, and authorization. Runtime
acceptance emits the original agent provenance; durable append binds the correction
to that turn. The outbox must persist accepted inputs before turn settlement. Multiple
ledger receipts can therefore own one turn, and settlement creates each opted-in
callback idempotently. Schema v25 replaces the unique turn index with a nonunique index, preserving
message identities and migration backups. No new execution authority is granted.

Steering is accepted only at existing safe runtime boundaries. A stale target falls
back to queued/new-turn delivery; uncertain transport keeps the same receipt for
retry. Admission result is distinct from completion. Plugin revisions need a matching
host, and old callers remain queue-first. Human steering semantics are unchanged
except that forged agent provenance is rejected rather than silently accepted.

## Consequences

The assistant and ordinary agents share the same capability. Permission ceilings,
immutable origins, no automatic model/configuration change, and approval boundaries
remain mandatory. Crash/restart and real-model acceptance require separate testing;
unit tests cannot establish multi-hour recovery guarantees.
