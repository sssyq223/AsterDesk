# Trusted owner input provenance for personal assistant follow-ups

Status: Accepted
Date: 2026-12-31

## Context

A `user` role describes a conversational role, not the author of the input.
Plugins, automation, history replay and generated command expansions can also
produce user messages. A future natural follow-up extractor must not treat
those messages as statements personally made by the owner. A broadcast after
persistence is useful for waking a worker, but is not a durable source receipt.

## Decision

The host owns a separate, immutable provenance record committed atomically with
a newly inserted user message. A private append boundary accepts origin only
from trusted host callers. The generic message append and plugin boundaries do
not create provenance, regardless of serialized message fields.

The desktop main-window IPC path uses a process-local object-identity marker.
The remote runtime requires a server-authenticated owner principal with an
active connection identity. These are independent admission paths; an internal
owner principal alone does not establish a human remote input. History replay,
automation, collaboration and slash-command expansion are not admitted.

A retry may reuse an existing user row, but must never backfill provenance for
an old row or upgrade an untrusted row. The record is bound to the host session,
turn and durable message identity/content. Removing or changing the message
must not leave a valid source receipt that can attach to replacement content.

The private incremental read boundary returns bounded source identities, not
an authorization to extract content or send a follow-up. Old databases upgrade
without attributing any historical message to the owner.

## Follow-up consent foundation

Schema v44 adds a separate, default-off per-session follow-up authorization.
Only the private `pi-host` transport can read or change it; there is no renderer,
plugin or model tool entry point in this slice. This is independent of reminder
follow-up grants. Collaboration worker sessions cannot read or enable this consent.
`getFollowUpAuthorization` returns `enabled`, `revision` and
`enabledAfterSeq`; absent rows read as false/0/0. `setFollowUpAuthorization`
requires `expectedRevision`; stale revisions fail, including repeated stale
requests. Correct-revision same-state requests are idempotent. State transitions
increment the revision. Each enable snapshots the session's current provenance
ledger sequence, not the unrelated transcript message sequence. Disabled-period
and older inputs therefore cannot be admitted by choosing an earlier cursor.

`listFollowUpInputs` requires the current enabled revision and clamps `afterSeq`
to the Host-owned watermark. It reads authorization and durable source receipts
in one SQLite snapshot under the Host state lock, returning the same body-free
bounded descriptors as the source API. The old `listOwnerInputs` remains a source
inspection API, not extraction permission. Every history message update/delete
atomically disables an active authorization and advances its revision, alongside
the existing conservative source-receipt retirement. Re-enabling takes a fresh
watermark; neither restarting nor rewriting history grants retroactive consent.

This foundation does not schedule extraction, store candidates, authorize sending,
or provide an opt-in UI. A later consumer must revalidate its authorization
revision before every externally visible action, not treat a prior list result
as perpetual permission. Incremental processing and outbox fencing are separate
follow-up slices.

## Consequences

Idle scheduling, candidate extraction and delivery remain separate work. This change starts no
model request, sends no notification and writes no long-term memory.

Conservative omission is preferable to assigning a false human source. Existing
message persistence, execution and plugin contracts retain their behavior;
trusted persistence failures block a turn rather than silently falling back.

Queued prompts currently reconstruct their execution request without carrying a
trusted human-input attestation. They therefore remain generic, even if initially
submitted by an authenticated owner. A future queue integration must retain a
server-owned receipt; serialized origin fields or an internal owner principal
must not be used to recover provenance.

## Idle incremental cursors

Schema v45 adds an independent cursor per enabled authorization epoch. The Host
owns `lastProcessedSeq`, `pendingUntilSeq`, receipt time and `nextRunAt`; the
cursor's `revision` is separate from `authorizationRevision`. Enable/re-enable
starts at the consent watermark, and consent revocation retires the cursor in
the same transaction, including history-rewrite-triggered revocation.

A trusted append registers its pending range in the same SQLite transaction as
the message index and provenance receipt. Registration failure rolls back these
records and the synced JSONL append. The fixed initial idle window is 600000 ms
from Host receipt time, never the client's message timestamp. Duplicate appends
and recovery do not postpone it. Database startup reconciles enabled, visible,
non-worker streams against the receipt ledger; missing registration is rebuilt
without consuming input. No background model timer is installed here.

The frozen private `pi-host` transport exposes `session.getFollowUpCursor`
(`sessionId`, `authorizationRevision`), `session.listDueFollowUps` (`limit`,
1..200, default 100; Host time only), and `session.readFollowUpBatch`
(`sessionId`, `authorizationRevision`, `cursorRevision`, optional `afterSeq`
and `limit`). Batch reads clamp the lower bound to the processed watermark,
reject positions above the captured pending bound, and validate JSONL digests.
New input invalidates an old cursor revision; callers restart rather than
silently extending a page. Source retirement is committed and invalidates the
current batch, with pending state recomputed without advancing processed state.
The descriptors contain no message body. Due entries can still need source
validation; consumers must read the batch before doing any work.

There is intentionally no acknowledgement/checkpoint method: no extractor or
candidate transaction exists yet. Reading, reaching the deadline, restarting,
and encountering invalid receipts never acknowledge processing. This slice
adds no UI, model calls, candidate creation, notifications or proactive sending.
