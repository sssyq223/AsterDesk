# ADR: Durable collaboration restart interruption notifications

- Status: Accepted
- Related: [Feedback and clarification](assistant-feedback-clarification.md)

## Context

Startup marked in-flight collaboration records interrupted without a completion
callback to their source. Users could then continue a worker directly, but those
ordinary turns were correctly outside the original task provenance. A missing
interruption signal made that distinction difficult to understand.

## Decision

Recovery snapshots newly interrupted operations and updates them together with
eligible interruption callbacks in one database transaction. Existing callback
idempotency keys remain authoritative. Notification opt-out and deleted-source
handling are preserved; completion messages never produce callback loops. The
callback describes interruption, not successful completion or acceptance, and
does not replay the original task.

Unclaimed queued completion callbacks survive subsequent restart so the existing
outbox can deliver them. Already claimed/running callbacks are not replayed. Queued
work held by the existing turn queue retains its existing behavior. Late settlement
cannot overwrite a terminal interruption or promote intermediate/unflushed text to
success. Historical interrupted rows are not bulk backfilled.

Delivery still uses the existing authenticated completion bridge, permission
ceiling and idempotent turn admission. A busy destination uses normal queue
admission. Missing runtime/bridge, busy admission and shutdown-related transient
failures leave completion receipts queued for the existing periodic outbox drain.
Stable callback and admission identities survive lost acknowledgements. No new
timer or immediate retry loop is added. Permanent permission/plugin failures fail
closed; original task failure behavior is unchanged.
Neither interruption notifications nor subsequent result hand-back may override
newer user stop/pause instructions or grant additional execution permissions.

## Verification and limits

Host regressions reopen isolated real databases, test repeated restart,
transaction rollback, deleted senders, notification opt-out, pending callbacks,
claimed callback non-replay, stale settlement, unflushed success and held queues.
Desktop service tests exercise callback targeting, stable admission identity,
busy queue behavior and failed admission without replaying original work.

These are deterministic database/service tests, not physical power-loss or
installed-app acceptance. Later ordinary user turns do not inherit task provenance;
explicit continuation hand-back requires separate authority and evidence checks.


## Explicit manual continuation hand-back

The original interrupted work card exposes a desktop-only native modal. Opening,
reading and choosing never dispatch anything. The user selects a readable report
summary, previews the exact escaped report and explicitly confirms hand-back for
verification, not acceptance or renewed execution. Source identity comes from the
authenticated main-renderer viewing context; plugin/internal/remote invocation is
not registered. Session/generation fences reject stale responses.

Host validates the exact interrupted receipt, original turn, source and worker;
both current permissions and the original ceiling apply. Grant-backed work also
requires a live grant and unchanged current project/model binding. A historical
candidate with a different model is skipped without hiding eligible candidates;
revocation, expiry and current scope/model drift remain request-level failures.
The worker must be idle. Only later completed ordinary-user turns with an exact
nonempty final assistant report, no collaboration provenance and intact transcript
metadata qualify. The bounded search examines the latest 32 completed turns, at
most 256 messages per turn and reports of at most 12,000 characters; omitted or
ineligible history is not silently substituted. Original tasks without a bound
turn have no candidates. These limits are not a claim of exhaustive history search.

Confirmation rechecks identities and a SHA-256 digest of exact report bytes. One
transaction persists a completed, non-executable synthetic receipt, private
lineage and a normal completion callback with a pending-verification notice. The
original interrupted receipt and the ordinary manual turn are not altered. The
same confirmation is idempotent across reopen; a different report for the same
interruption conflicts. No schema migration or original-task replay is involved.

Tests cover ownership, permissions, candidate chronology/integrity, model filtering,
revoked/expired grants, current scope drift, idempotency/reopen, rollback, synthetic
receipt notification compatibility, stale renderer responses and transient outbox
recovery. The isolated real-component browser fixture covers 1100/390px light/dark,
readable labels, escaped text, modal focus/Escape/close, loading/empty/error states,
explicit selection, confirm-once and retry. Installed-app/model behavior and actual
power loss remain separate manual acceptance; a notification never overrides a
newer user stop or authorizes work beyond the original instructions.
