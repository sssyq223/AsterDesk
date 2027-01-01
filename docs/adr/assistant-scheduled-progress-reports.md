# ADR: One-shot scheduled progress reports

Date: 2026-10-31
- Status: Implemented; packaged and real-model acceptance pending.

## Context

The assistant delegates through ordinary Session Orchestrator receipts. The older
project-task core has a reportAt field but only stores its reports in its own
panel ledger. Wiring that field alone would not cover ordinary assistant dispatches.
Scheduled reporting must not silently introduce another executor or use titles as
business identity. This increment covers one specified dispatch, not a whole
multi-step business task and not automatic review or recurrence.

## Decision

Reuse the local one-shot reminder scheduler, persistence, owner checks, retry
budget, identity-reset guard and dedicated renderer delivery event. Extend
AssistantReminder create with optional reportTarget {sessionId,messageId}. The
text field is the user-visible report title; dueAt remains an explicit-offset ISO
time. Missing reportTarget preserves ordinary reminder behavior and fingerprints.

The target must be an existing task receipt whose source is the current assistant,
whose target matches sessionId and whose ID matches messageId. Verify on create
and again before preparing the due report. Reject ordinary workers and unrelated
receipts; never select by title or silently spawn work. Native manual updates may
change title and due time but cannot replace reportTarget. Cancelling the schedule
does not cancel its worker.

Model create/update uses the same current-owner verifier as ordinary reminders;
reportTarget never bypasses it. Copy the entire current owner's plain command into
ownerRequest (at most 512 characters). Host wakeContext, listOwnerInputs and the
original getMessage must agree with the active top-level tool turn and a trusted
desktop-owner/remote-owner receipt. Preserve current owner/history, identity,
Host and turn guards across awaits and ledger persistence.

The narrow Chinese report grammar is [请]<time>汇报<title> for create (for example,
1分钟后汇报项目进展), and [请]把<title>的汇报改到<time> for rescheduling.
Time uses the existing relative minutes/hours, local clock/tomorrow, or
explicit-offset ISO grammar, anchored to the original Host receipt. Reports remain
one-shot; recurrence is not inferred or added. Title, time and report-vs-reminder
kind must match exactly. Ordinary 提醒我 commands cannot authorize reportTarget,
and report commands cannot create or update ordinary text reminders. Quoted,
conditional, plan-only, stale and missing-evidence requests fail closed. Unsupported
wording requires clarification, not intent inference.

Model rescheduling preserves the title and immutable target, and requires exactly
one scheduled/failed report row with that title; title only identifies an existing
schedule for an edit, never a business receipt. Repeated create calls from the same
owner receipt deduplicate under its stable owner key even with different tool-call
IDs. Two subscriptions to the same target require two explicit trusted owner
receipts. Reconcile uncertain replies through list and the same owner command;
a changed payload under its key is rejected rather than creating another row.

At due time read only the specific receipt and, for running receipts, a bounded
session status projection. Retry activity must match both receipt and turn. A
session-wide permission wait is qualified as possibly unrelated to the receipt.
No transcript history, model completion, new dispatch, review or task resume is
triggered. Failed status returns a coarse explanation rather than raw errors.
Worker summaries are limited to 1800 characters and explicitly unverified data.
Missing blockers or confirmation details mean unknown, not no blockers. Completed
means execution ended, not that tests passed. A report is an
observation of this dispatch; it does not aggregate later rework or other receipts.

Persist the generated reportContent and reportObservedAt before appending the chat
message. Reuse that snapshot, delivery timestamp and stable message ID after lost
append replies/restarts; do not refetch changing status during a delivery retry.
Failures before snapshot creation retry reading the receipt. Therefore recovery
may observe later state; observation time is explicit. Missing/deleted receipts
fail delivery under the existing bounded retry policy, never fabricate progress.
The snapshot is not user input and is not executed as instructions. Schedule list responses omit saved reportContent so ordinary registration lookups do not repeatedly feed worker summaries into model context.

The additive optional fields stay in the version-1 reminder ledger. Existing
text reminders load unchanged. An older build does not understand reportTarget:
do not downgrade with pending reports (cancel them first); old builds are not
claimed to deliver reports correctly. Identity reset remains blocked while any
reminder/report is scheduled or delivering.

## UX and limits

Tasks and Reports labels report rows distinctly, preserves target binding during
editing, and supports cancelling only the schedule. Registration is conversational
using the exact receipt from the assistant's existing dispatch; no manual raw-ID
form is added. At due time the message and in-app toast use the existing reminder
path without altering streaming messages or approvals. Local app/awake requirements,
overdue catch-up, five-attempt retry limit and delivered-not-read semantics remain.
The older project workflow reportAt mechanism is unchanged and separate; do not
promise this increment upgrades that path or aggregates a project automatically.

## Verification

assistant-progress-report.test.mjs covers production controller scheduling with
model bridge offline, current trusted owner admission, report-vs-reminder matching,
explicit rescheduling, same-owner idempotency/two-owner subscriptions, stale-await
rejections, exact target ownership, due-time revalidation, cancellation/edit,
restart/lost-reply stable snapshots, read outages, status projection, bounded
summaries and command validation. Existing reminder/controller/restart/delivery
regressions remain mandatory. assistant-progress-report-browser-check.cjs mounts
the production panel with isolated transport for label/edit/cancel/target checks.
Real model registration, installed Electron, physical sleep/wake, and actual
provider outage acceptance remain separate user trials.
