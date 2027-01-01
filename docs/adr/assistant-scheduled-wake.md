# ADR assistant-scheduled-wake: Program-owned idle chat

- Status: Accepted; isolated test candidate, not a stable release or full live-model acceptance
- Date: 2027-01-01

## Context

Model-scheduled appointments mixed background-contact consent with model choices
about future times and successors. The replacement is a program-owned idle
opportunity: the model decides only whether to speak now, not when to run again.
Old natural-follow-up or model-scheduled-wake consent must not authorize this new
paid behavior. Ordinary explicit reminders and executable tasks remain separate.

## Decision

Reuse the existing `AssistantTasks` file ledger, controller's three-second timer
and serialized queue. Do not add a scheduler, routing classifier, small-model
pass, intent ledger or multi-checkpoint itinerary. The program creates a wake
ledger row for each started check; there is no model-created pending appointment.
`pending` remains in snapshots for compatibility and is always `null`.

The native personal-assistant panel provides a new, default-off paid opt-in with
`policy: "idle-v1"`. Legacy consent is not inherited. Only the native main frame
can configure, enable, resume or confirm a manual run. Mutations compare
`expectedRevision`; conflicts reload state without retrying a paid call. The
model tool schema no longer advertises wake scheduling. The controller rejects
legacy `mode: "wake"`, `wakeAction` and `prompt` task inputs; omitted mode and
`mode: "execute"` retain ordinary task execution and its authorization.

### Idle cycle and paid admission

The idle clock starts from a trusted Host owner-input receipt timestamp, never
from assistant/tool completion, synthetic messages or a user-role row alone.
Default idle time is 45 minutes (integer 5..720); the interval between started
checks defaults to 120 minutes (integer 5..1440). Automatic eligibility observes
both the full idle window and `lastRunAt + intervalMinutes` cooldown.

Each trusted new owner input resets the cycle to two available paid starts and
clears waiting, but does not clear manual pause, cooldown or the automatic daily
budget. At most two starts are allowed per cycle: silence, errors and aborted
started work all consume an opportunity. Busy skips do not. Any visible message
sets waiting for a new trusted owner input, regardless of the unused opportunity.
A new local day resets only the four-start automatic daily budget; it cannot
revive an exhausted cycle. Automatic starts require local 08:00 inclusive to
22:00 exclusive in the stored timezone.

Native **Run now...** requires separate **Confirm paid run** and revision CAS,
not an appointment. It bypasses the idle/cooldown clock, automatic hours and
automatic daily quota, but not off, pause, waiting, cycle exhaustion, busy,
missing trusted owner context or identity/input/publication fences. A manual
start consumes a cycle opportunity and updates `lastRunAt`, not the automatic
daily count. Confirmation does not make a provider call free.

Pause/off aborts and fences in-flight generation and leaves no pending work.
Enable, resume, settings changes, app restart and system resume rearm a full idle
window; they do not reset cycle/day/cooldown gates or replay a paid reservation.
The app must be running and the desktop awake. Timers are eligibility checks,
not exact-time delivery promises or catch-up alarms.

### Explicit alerts versus autonomous follow-up

A wake pause stops assistant-initiated follow-up, not the owner's fixed alarms.
Requiring a native confirmation for every explicit alarm would conflate these
permissions and add friction without addressing tool substitution. Instead,
model-issued reminder create/update requires evidence bound to the fresh trusted
owner request and its content/time; a model-supplied source label is not a grant.
Conservative admission rejects unclear requests rather than silently creating
alarms. Native manual reminder creation and existing delivery remain separate.
The model boundary accepts a bounded command grammar, not arbitrary natural
language: exact current-turn owner text plus matching alert content, time and
recurrence. Supported forms include local clock/tomorrow, relative minutes or
hours, explicit offset-bearing ISO time, daily, selected weekdays and month days,
and an explicit text-matched reschedule. Existing task progress reports remain
available only for explicit report commands such as `1分钟后汇报项目进展` or
`把项目进展的汇报改到明天21点`, bound to an owned task receipt. Ordinary reminder
commands cannot authorize `reportTarget` and report commands cannot create static
alarms. Quoted/conditional/compound phrasing, named foreign zones and other
recurrence intervals require clarification. This intentionally narrows model
create/update compatibility; it does not narrow the native reminder UI.
Admission checks the current top-level tool/turn, Host provenance and freshness
again across asynchronous reads and before ledger commit. Relative requests use
the Host receipt time, not a later retry's clock.

Memory remains durable context, not a scheduling alternative. An unfinished
activity does not authorize an alarm, memory-as-scheduler promise or worker.
Idle consent authorizes only these bounded background checks. Existing reminder
request evidence and native manual reminder authorization are unchanged;
explicit reminders, including cross-day reminders, need no extra wake-specific
confirmation. Tool details retain actual inputs and receipts, not private
reasoning; a successful read is not a successful reminder registration.

### Restricted generation and atomic publication

At each admitted start Main obtains fresh complete history and Host owner fences
through `session.wakeContext` and verifies the receipt timestamp separately via
`session.listOwnerInputs` in Main's idle-context adapter.
The isolated `assistant.wake` operation receives current model/persona bindings
and an internal `wakePrompt`; that input name is retained, not exposed as a model
scheduling tool. Model output is strictly `{ text: string | null }`. `nextWake`
and all other model-output fields are rejected. Usage, accounting and typed
errors are native runtime metadata, not model-authored scheduling decisions.

Only bounded `read_tasks` and `read_reminders` snapshots are available: no memory,
reminder mutation, worker, delegation, action, file, browser, notification or
transcript-write tools. Generation stages one reply or silence, never streams a
draft into history, and never creates an owner-input receipt or ordinary turn.

Main rechecks consent, current generation, owner input and idle state before
publication. Host atomically checks primary-assistant identity, session
`ownerSeq`, global owner watermark, opaque `historyRevision`, idle/queue state
and message-ID deduplication in `session.appendWakeMessage`. Trusted new owner
input immediately aborts obsolete generation; history edits/deletions also fence
drafts. Publication appends at most one complete assistant message, with no
worker callback, execution report or system notification. Preserve usage/error
accounting for stale, aborted or failed results even when nothing is published.

### Persistence and compatibility

Durably reserve cycle usage, automatic-day usage when applicable, `lastRunAt`
and the started-check identity before provider I/O. Interrupted/reserved starts
are terminal on recovery: no automatic retry, paid replay or late catch-up.
Cancel legacy nonterminal wake rows, including old assistants' rows; preserve
terminal records, reminders and historical transcripts. State extends the
existing controller file with optional `policy`, `idleMinutes`,
`intervalMinutes`, `cycleChecks`, `nextCheckAt`, `lastOutcome` and `lastOutcomeAt`.
Outcomes are `sent`, `silent`, `skipped`, `failed` or `interrupted`. No SQLite
migration or schema version change is required for this policy transition.
Schema 49's prior retirement of rule-based natural follow-ups remains separate.

Failure observability extends the same optional state, not a new log store.
Native diagnostics keep phase, request ordinal, optional captured HTTP status
and canonical allowlisted category/summary, surfaced in expandable panel details.
Raw provider prose is unsuitable for durable diagnostics because it may echo
credentials, user text or reasoning. Rebuild summaries from known codes at the
runtime, persistence and display boundaries instead; do not retry a failed paid
check just to collect more evidence. This trades verbatim provider explanations
for safe, bounded categories. Existing failures whose detail was discarded
cannot be retrospectively diagnosed by successful offline protocol fixtures.

## Consequences and alternatives

Program ownership makes cost ceilings and lifecycle rules deterministic without
model-created appointments or successors. It deliberately gives up exact-time
contextual follow-up; explicit owner alarms still use the existing reminder
path. Reusing the queue/timer and file ledger avoids competing lifecycle owners;
Host retains SQLite and atomic transcript authority. Stale-output rejection can
discard already-paid work, so accounting must survive publication failure.

## Delivery status

This decision records the source candidate contract, not packaging, restart or
live-provider acceptance. Documentation updates do not update a running build.
Deterministic checks and optional owner-chosen paid acceptance are separate;
this documentation task runs no real-provider or live-app tests.

## References

- [IPC and private Host contracts](../spec/03-runtime/01-ipc-protocol.md#personal-assistant-scheduled-wake)
- [Runtime lifecycle and bounds](../spec/03-runtime/02-agent-runtime.md#personal-assistant-scheduled-wake)
- [Storage compatibility](../spec/03-runtime/04-data-storage.md#program-owned-idle-chat-state)
- [Concrete testing steps](../assistant-scheduled-wake-testing.md)
- [E2E acceptance](../spec/06-delivery/04-e2e-test-plan.md#e2e-assistant-scheduled-wake)
