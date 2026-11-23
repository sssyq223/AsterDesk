# ADR: Verified collaboration pause outcomes

- Status: Accepted for implementation; packaged user acceptance pending.

## Context

A safe-boundary steering request ends a worker turn. The delivery receipt is
correctly completed, but presenting that as a completed business task misleads
users when unfinished work awaits continuation.

## Decision

Keep delivery settlement unchanged. Persist a separate Host-owned outcome keyed
by the original task receipt in `session_collaboration_outcomes` (schema 26,
backed-up migration from 25; cascading receipt deletion). `recordPause` is a
plugin-only authenticated mutation. Only the original dispatcher/plugin may
annotate its completed task, with a completed same-turn message receipt carrying
a nonempty result and a note. Newer task dispatches reject first-time stale
annotations. Same-evidence repeats are idempotent and do not overwrite history.
No transcript edits, guessed keywords, retroactive backfill or new authority.
The coordinator reviews semantic pause evidence; Host validates its provenance
and settlement, not the meaning of natural-language results.

Project the outcome on receipt reads and summaries. Task cards render paused
only when delivery status is completed and the structured outcome says paused;
failure/cancellation retain precedence. Existing observer refreshes fetch late
annotations. Continuation creates a new receipt in the original worker while
preserving prior paused history.

## Limits

This is cooperative pause reporting, not process suspension, runtime checkpoint
serialization, a scheduler, or proof that arbitrary external operations stopped.
The existing cancel operation remains the mechanism to interrupt execution.
Old completed receipts remain unchanged. Host/runtime/plugin must be delivered
together and real-model adoption must be tested after manual restart.
