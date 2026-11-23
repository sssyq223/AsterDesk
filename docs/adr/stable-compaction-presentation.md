# ADR: Stable compaction presentation across retries

- Status: Accepted
- Date: 2026-11-20
- Amends the transcript presentation portions of ADR 0061 / 0064 / 0301

## Context

Asynchronous compaction previously announced no transcript row until its
checkpoint was installed. Inserting that receipt could split an already painted
tool group and change its height. Retrying against a newer message boundary also
changed where the receipt appeared. A model-context checkpoint boundary cannot
double as a stable presentation anchor.

## Decision

Use one host-persisted, versioned pending presentation slot per session in the
existing `kv` table (`session.compaction-progress.v1`). Runtime start, failure,
interruption and retry update that slot. Its identity and initial message anchor
remain immutable until successful installation. Attempts advance monotonically.

The successful checkpoint carries this identity/anchor in `details.presentation`;
its actual `throughMessageId` and `firstKeptMessageId` still determine model
history. Host append clears the matching pending slot; reads recover an interrupted
append/cleanup pair. Host startup marks unfinished running slots interrupted.
Truncating away the anchor drops the pending slot. Forks remap completed display
anchors and do not copy pending operations.

Renderer progress and receipts merge by the same identity. Completion wins over
late progress, and newer attempts win over old snapshots. The row uses one fixed
line in every phase, including folded turn processes; receipt details open on
demand. Messages and marks share a deferred render snapshot.

## Alternatives and consequences

- A renderer-only placeholder would disappear on reload or window changes.
- Reusing the checkpoint boundary would move retries or alter model context.
- A new SQL table or a transcript record kind would add unnecessary migration
  surface for a single bounded, unfinished UI record.

The optional fields are additive. Legacy checkpoints without presentation metadata
keep their existing anchors. No credentials, model content or summary is stored in
the pending slot. The internal write RPC remains session-scoped and is not an AI
tool. Persistence failures are logged without blocking context safety/recovery.
