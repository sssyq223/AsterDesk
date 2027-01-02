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
preparation completion, interruption and retry update that slot. Its identity and
initial message anchor remain immutable until successful installation. Attempts
advance monotonically.

The successful checkpoint carries this identity/anchor in `details.presentation`;
its actual `throughMessageId` and `firstKeptMessageId` still determine model
history. Host append clears the matching pending slot; reads recover an interrupted
append/cleanup pair. Host startup marks unfinished running/prepared slots interrupted.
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

## 2027-01-01 amendment: preparation is not installation

The pending phase enum adds `prepared`. Successful background generation publishes
this state through existing status events without installing a checkpoint. Runtime
guards the transition by job identity, binding/revision, generation and cancellation.
The renderer keeps running/prepared work visible independently of turn settlement;
prepared stops its clock and sweep. Installation retains the receipt at its anchor
while the turn is active; only a settled, collapsed process hides completed history.

Hiding the row at answer completion loses real ongoing work. Keeping `running`
until installation misrepresents a parked draft and counts idle waiting as generation.
A renderer inference from turn settlement cannot distinguish those cases. Explicit
runtime progress preserves that distinction with no new event kind or table. Same-attempt phase ordering blocks delayed regressions;
completed receipts remain authoritative. Progress-only late statuses cannot revive
conversation activity or overwrite its token ledger.

The enum extension requires matching app components: older hosts reject prepared
writes. Existing records remain readable, no schema migration is needed, and restart
marks a prepared slot interrupted because its unpublished draft is memory-only.

## 2027-01-02 amendment: read-only prepared summary

Live prepared status may include `preview: { summary }`. The row uses the completed
automatic wording and opens a read-only reader immediately; phase, installation,
generation, ledger, request boundaries and folding remain unchanged. Manual receipts
use explicit completed manual wording. Initiation and running labels do not change.

The alternative of installing early would change model-context safety. Keeping a
waiting-only reader would hide an already generated summary. The optional live field
separates reading from installation: runtime publishes it only after the existing
job/revision/generation/abort guards, explicitly excludes it from durable writes,
and clears it on failure, interruption, retry or restoration. Same-attempt durable
echoes retain live enrichment; terminal progress and receipts dominate stale previews.
Renderer re-entry hydrates from live status; restart never recovers an applicable
draft. No SQL or durable progress contract changes are needed.
