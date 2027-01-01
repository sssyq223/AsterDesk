# ADR assistant-reminder-check-ins: Host-owned reminder feedback

- Status: Accepted

## Context

A recurring reminder needs a stable identity for grouping, separate from the
message that accepts a check-in. An additive seriesId in the scheduling ledger
survives recurrence edits and pruning. It is scoped to its owner and grants no
authority. It is not a second scheduler or an automatic enrollment in a plan.
Legacy rows resolve only through retained same-owner recurrence links on load;
the next ordinary save persists that projection. If older history was pruned,
the earliest retained ancestor anchors the chain. Never join by display text.


Device-local marks can disagree across desktop and mobile. Delivery, user
completion and the next occurrence are different facts. The reminder scheduler
already has unique delivery IDs, including when a recurring reminder advances.

## Decision

Keep scheduling in the existing reminder ledger. Use the Host database (feedback introduced at v40,
series grants at v41, request settings at v42) for feedback and replay protection, scoped to the assistant session
and the actual delivered message. Do not mirror feedback to the JSON ledger.
Main resolves session ownership and eligibility; the Host checks the persisted
source and atomically applies a versioned set, not a toggle. Only UI callers
can request it. The remote contract is additive and returns no session override.

## Recurring consent

A recurring schedule is not consent. Host v41 adds session-scoped revisions
and request receipts keyed by the stable series identity. The schedule stays
in the existing JSON ledger; no authorization flag is copied into it. Main
derives the series and first eligible due time from a versioned scheduled row.
The model cannot grant consent. Host enrolls an untouched, indexed delivery
only under the matching live revision. Revocation invalidates automatic
follow-ups and pending reservations in the same transaction, without touching
manual one-off consent. A disabled revision prevents replay after re-enabling.
Only the current schedule controls consent. Once a successor exists (even
if later pruned), retrying or cancelling its failed predecessor is local to
that occurrence. Compare the original due time, not the retry time, to the
grant boundary; actual delivery starts the configurable bounded window.

SQLite and the ledger cannot share a commit. An edit validates first, revokes
before saving, and leaves consent off if the rename fails. Recovery scans
recent actual deliveries on startup and ledger changes; the Host decision is
idempotent and never extends a window. Missing authority fails closed.

## Consequences

Server state wins even when unchecked. Older device-local data is left intact,
not merged by text or uploaded without attribution. Retention limits which
messages can be acted on. A failed read cannot permit a local write. Adding a
separate feedback store costs one read per refresh but prevents a recurrence,
snooze, delivery receipt or model reply from silently asserting completion.
A check-in alone never authorizes escalation, follow-ups or profiling.

## Explicitly skipping an occurrence

Stopping prompts and reporting a skipped occurrence are different choices.
Keep skip in the existing action log, not a second store or a synthetic
check-in. Only the latest applied action determines the skipped
flag, so conflicts and replays cannot displace it. A new revision closes
any active policy and invalidates reserved sends, including the final one.
The series grant is untouched. A manual check-in can correct the decision;
undoing it cannot restore the old policy. No database migration is needed.

## Explicit follow-up on one delivery

An explicit confirmation on an unchecked, unskipped delivery can authorize one or
two extra notifications in a configurable window, defaulting to 30/110 minutes
and a 120-minute cutoff. Manual start rejects a window crossing desktop-local
midnight; automatic enrollment skips such a window. Manual timing uses action
`now`; automatic timing uses actual `deliveredAt`. The optional policy belongs to that
occurrence in the same v40 feedback record. Main supplies the clock and runs
the due check on the existing serial lane, without a model or a second
ordinary reminder. Check-in, mute, reschedule and due claims compete on the
same revision. Completion ends the policy permanently, even after undo.

Host reserves a slot before Main appends its stable chat message. The latest
applied revision carries a pending round until a matching assistant message
is indexed in that session. An insert trigger records acceptance in the same
transaction. Reindex reconciles retained receipts with the rebuilt index.
Removing a follow-up does not undo acceptance; deleting its source removes
all feedback. Legacy reservations have unknown outcomes and are not retried.
Main repairs only a still-valid pending chat slot, never a native notification.
A dedicated Host append takes the SQLite writer lock before it rechecks the
source, revision and deadline. JSONL is still file-first, not part of the
SQLite transaction. When the stable id exists only in the transcript, Host
rebuilds the index in transcript order with surviving turn ownership instead
of appending twice. A collision in another session must never rename the id.
Acceptance is not proof of display or completion. A late wake may skip the
first slot, so the count alone cannot
identify the reserved round. Extra messages refer to the original check-in;
they never grant a new occurrence, recurrence policy or profiling permission.

## Configurable settings and goal management (slice 7)

`AssistantFollowUpSettings` contains `rounds: 1 | 2` and integer `firstMinutes`,
`finalMinutes`, `cutoffMinutes` in `5..720`. One round requires final = first;
two require final >= first + 5; cutoff >= final + 5. Defaults are `2/30/110/120`,
not fixed windows. Snooze never extends cutoff or crosses local midnight. One
round emits final round `2` only, `followUp.rounds: 1`, without `skippedFirst`,
even after early snooze. Only `start` and series `enabled: true` may include
settings; other actions/disabling must omit them, including null.

Replacing an enabled grant requires explicit different settings, current CAS
revision and a replay-safe request ID. Reusing the ID with changed settings
fails. Replacement/disable atomically ends old grant-linked active/pending
windows, not manual windows; new settings affect only future matching deliveries,
never restart this occurrence. V42 adds nullable `request_settings` to the two
receipt tables (`assistant_reminder_check_ins`, `assistant_reminder_series`).
Legacy null fingerprints remain valid; old grants use default settings. Migration
backs up native v41 before advancing to v42 and extends known team-preview
v29/v30 layouts without changing their stamps or replacing a verified backup.

Desktop and phone group by stable owner-scoped `seriesId`, never equal text;
every delivery has independent `messageId`. Both separate current delivery from
next scheduled item and count completed/skipped/unconfirmed only from retained
authoritative records, not missing feedback or lifetime history. Schedule edit/
stop-plan, stop occurrence follow-ups and disable future consent are distinct.
Editing or cancelling revokes future-series consent and fences its linked
windows; delivered messages and independent manual windows remain intact.

Desktop shows scheduler time zone and follow-up timing preview. Phone accepts
optional snapshot `timeZone`, reminder `seriesId`/`messageId` and feedback
`seriesId`. Host lists advertise outer `configurable: true` even empty and
entries do too; the phone contract defines `snapshot.checkInsConfigurable`.
Main currently drops the outer flag and the snapshot producer does not populate
it, leaving empty-list capability discovery unfinished. Hosts lacking this
capability receive no settings, retaining basic actions without configuration
editors. Scheduling stays JSON; A2 natural revisits, A3 commitments and full
business SQLite migration remain incomplete. Acceptance scenarios are not
claims of executed or passing tests.
