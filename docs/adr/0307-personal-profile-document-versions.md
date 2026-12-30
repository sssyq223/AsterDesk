# ADR 0307 — Personal profile document versions

- Status: Accepted for implementation
- Date: 2026-12-22
- Scope: Host-owned personal-profile document history and manual editing
- Related: [Assistant long-term context](assistant-long-term-context-and-memory.md)

## Context

Individual memory revisions do not provide a coherent historical five-chapter
profile. A whole-document editor must preserve prior snapshots and detect stale
saves without promoting prose into evidence-bearing memory or rewriting records
owned by other scopes. A manual save before the first extraction must not claim
to be the first successful compaction.

## Decision

Rust Host owns immutable, session-partitioned document snapshots in SQLite.
A successful profile extraction accompanying a new compaction checkpoint creates
v1.0, v2.0, and so on. Manual saves increment the current minor version; a manual
save before any snapshot creates v0.1. The next successful compaction creates
v1.0, not v0.2. Every version retains its complete five chapters and timestamp.
History is newest-version-first, not timestamp-ordered. No history is fabricated
from pre-migration records or old checkpoints.

The desktop-only `memory.manage` boundary gains three actions:

- `profileHistory { profileSessionId, limit? }` returns
  `{ versions: [{ id, major, minor, createdAt, source }], currentVersionId }`.
  Default limit is 50; integer range is 1..200. An empty history has a null current
  ID. History is bounded at read time, not pruned from storage.
- `profileDocument { profileSessionId, versionId? }` returns `{ document }`.
  Omitted ID selects the current version; absent or foreign versions return null.
- `profileSave { profileSessionId, expectedVersionId, sections }` returns
  `{ document }`. The expected ID is mandatory and must exactly match current,
  including null before the first version. An immediate write transaction
  serializes the check and insert across connections. A mismatch fails with
  `CONFLICT: profile document version changed` and writes nothing.

A document is `{ id, major, minor, createdAt, source, sections }`; `createdAt` is
Unix milliseconds and `source` is `compaction` or `manual`. Sections contain exactly
one `{ section, content }` for each of `work_learning`, `personal`,
`stable_preferences`, `current_focus`, and `recent_activity`, in that order.
Unknown/duplicate chapters or additional section fields are rejected. Content is
limited to 20,000 Unicode scalar values per chapter and 80,000 total; existing
secret-marker rejection also applies. Empty content is valid and intentional.

### Compaction admission and reconciliation policy

Snapshot finalization is advisory and runs only from `sessions::append_compaction`
**after** transcript append and compaction-progress completion both succeed.
Reconciliation still admits evidence-bearing memory and writes its audit events,
but never creates a document snapshot. A reconcile-only attempt, cancelled or
oversized pre-append checkpoint, or failed continuation append creates no version.

The persisted `CompactionRecord.details.assistantProfileExtraction` must contain
`status: completed`, positive integer `chunks`, zero `failedChunks`, and no error.
The persisted `assistantMemoryReconciliation` must have nonnegative integer counts
and status `saved` with admitted records/candidates, or `unchanged` with no saved,
candidate or rejected entries. Failed, skipped, all-rejected, malformed and legacy
outcomes are skipped. Successful empty extraction is eligible through `unchanged`.
The Host additionally checks a live registered/enabled assistant in agent mode
and an existing through-message boundary owned by that exact session. Worker,
plan/goal, disabled, deleted and foreign-boundary sessions cannot create versions.
Diagnostics and outcome metadata are trusted Runtime lifecycle signals, never new
evidence or confirmation; normal candidate evidence checks remain unchanged.

The finalizer owns a separate immediate SQLite transaction for duplicate detection
and snapshot insertion. A unique session/checkpoint constraint prevents append
replay from creating another major, including after intervening manual saves.
A snapshot failure rolls back only this transaction and emits a fixed
`snapshot_storage_failed` reason through `tracing::warn!`, without error strings,
chapter contents, evidence or caller-supplied IDs. It never fails an already
successful continuation. Replaying append can retry a missing snapshot.

All five chapters freshly aggregate the current active, non-deleted profile projection:
global records plus only the exact assistant's session-local dynamic facts.
Ownership uses scope key, never editable origin text. Existing chapter and legacy
fallback classification is reused. Records are ordered newest-first and joined
with blank lines. Only whole record contents that fit the chapter/document limits
are included; overflow skips whole entries rather than clipping qualifications.
All original records and evidence remain available through existing memory APIs.

**Compaction preserves manual profile edits as its merge base.** When the latest
profile version is a manual save (`source: "manual"` or `minor > 0`), the next
completed compaction starts from that manual document's five chapters and
merges only newly created/updated active memory records (`updated_at > manual.createdAt`)
whose text is not already present in the chapter, recording a new major version
(`major + 1, minor: 0`). The latest manual document is also projected into
`existingProfile` inside `memory.assistantProfileContext` so the assistant and
future synthesis observe user edits directly. When no manual edit has occurred
since the prior compaction, all five chapters regenerate cleanly from eligible
memory records. Manual edits remain immutable in history and never directly
mutate underlying `memory_records` provenance.

### Security and persistence

All three actions require a live Host-registered assistant with active memory
enabled. Version queries and OCC are partitioned by that session even when a
caller supplies a known foreign UUID. Existing agent proxy boundaries remain
unchanged; document management is not an agent memory tool. The overlay is a
user-facing document, not a new model-evidence source or global confirmation.
Manual saves never modify memory records, revisions, origins, confirmations,
source evidence, candidates or cross-scope ownership. Only bounded version
metadata, not document content, appears in the manual-save audit event.

Schema v33 adds `profile_document_versions` after a pre-migration backup and an
atomic v32-to-v33 transaction. Fresh databases install the same table. The v31
upgrade chain passes through v32; team-preview v29/v30 receives the additive table
while retaining its existing identifying schema version. Sessions own snapshots
through a foreign key with `ON DELETE CASCADE` and session-prefixed uniqueness
indexes. Soft-deleted sessions cannot read or save documents. Restarts retain
snapshots and current-version selection. Transcript files, reconciliation and the
post-append snapshot transaction are not one atomic commit: a crash or snapshot
failure after transcript persistence can leave a successful continuation without
a profile version. This is intentional degradation, not a reason to roll back or
fail the continuation; no automatic startup backfill is promised. Snapshot failure
never rolls back admitted memory or its audit. Manual audit failure still rolls
back the manual snapshot. Older applications that support at most schema v32
will refuse a v33 file; use the migration backup, not a downgrade rewrite.

## Consequences

- The document endpoint is authoritative for manual document edits. Existing
  memory listing, recall and evidence-source behavior is intentionally unchanged.
- Old snapshots can contain later-forgotten information because history is
  intentionally retained; deleting the owning session removes all snapshots.
- History grows with successful compactions and saves. Read limits bound response
  size, not disk usage. Retention/explicit erasure needs a separate product policy.
- Successful compaction replaces the current manual document with a regenerated
  major version; manual prose remains available only in immutable history.
- Runtime forwarding, desktop contracts/editor, behavioral specifications and
  cross-process candidate acceptance are companion integration work. Runtime must
  forward successful extraction diagnostics even when candidates are empty.

## Verification scenarios

Host workflow tests cover first compaction, manual v1.1/v1.2, stale and null OCC,
next compaction regenerating all five chapters while retaining manual history,
history limits, checkpoint replay, restart, foreign session IDs, session deletion,
v0.1 baseline, successful empty extraction, failed/partial/absent diagnostics,
complete-section validation, character limits, secret rejection, disabled memory,
post-append snapshot rollback without continuation failure, reconciliation without
append, failed transcript/progress append, unsafe outcomes and mode gating, replay,
and additive v31/v32 migration with backup preservation.
The parent task must validate the Runtime-to-Host success envelope and desktop
history/read/edit flow on the actual integration candidate; these Host fixtures
make no claim about live model extraction quality.

## Addendum — daily versions

Short chats can run for months between compactions. Tie background refresh
to completed local dates, preserving the checkpoint and manual numbering
contract. A separate session/day table avoids rewriting prior snapshots
or manufacturing transcript checkpoints. This costs a full snapshot per
processed day and requires a merged history view. The existing reconciliation
path checks quoted evidence without accepting chat claims in a dated job.
The desktop scheduler owns timing and uses the selected assistant model.
Reading the dynamic chapters on demand keeps changes out of the chat prefix.
