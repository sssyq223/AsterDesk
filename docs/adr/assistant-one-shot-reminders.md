# ADR: Local one-shot assistant reminders

Date: 2026-10-30
- Status: Accepted for the desktop one-shot increment; packaged/live acceptance pending.

## Context

The personal assistant can coordinate project work, but a conversational promise
is not a persisted timer. Persona time awareness is optional context, not a
scheduler. A reminder must remain registered across page changes, model outages,
and normal application restarts without running a sleeping worker or model poll.

## Decision

- Keep a dedicated `AssistantReminders` service behind the existing desktop
  assistant controller. Electron Main is the single scheduler owner, using the
  existing serialized three-second loop. The service depends on the local Host,
  not on provider availability, a running model bridge, or the selected page.
- Store version-1 `assistant/reminders.json` beside existing assistant ledgers.
  Writes use a private temporary file, file sync and atomic replacement. Malformed
  ledgers fail closed and are never silently replaced. SQLite remains Host-owned;
  reminder chat messages are written using the existing Host API.
- This additive ledger does not migrate or reinterpret project-task state.
  Missing storage means no reminders. Final rows remain as local history.
- Allow only one-shot text, 1–2000 characters, with a valid ISO calendar timestamp
  containing an explicit offset. Require a future deadline within 366 days and
  limit each owner to 100 active reminders. No recurrence, shell command, project
  action, external integration, payment, or arbitrary executable payload exists.
- Bind every row to the current assistant identity. Runtime and Host policies
  reject ordinary workers and forged sources. Desktop management stays behind
  main-window sender validation, outside the plugin/internal invoke map and RACP.
  Check both Host identity and session existence before delivery; never create a
  destination session. Ordinary assistant deletion is already Host-blocked.
- Reject assistant identity reset while scheduled/delivering reminders exist.
  The controller serializes reset, management and tick operations. Completed
  history is not transferred to a replacement identity or silently deleted.

## Registration and delivery contract

`AssistantReminder` exposes list/create/update/cancel. List returns authoritative
`now` (UTC ISO) and `timeZone` (local IANA zone), even with persona time awareness
off. Clarify missing or materially ambiguous time; confirm the exact date/time
only after successful durable registration. The model gets no execution powers.
The [scheduled-wake decision](assistant-scheduled-wake.md#explicit-alerts-versus-autonomous-follow-up)
adds current trusted-owner request admission for model create/update calls.
Explicit fixed alerts still register without a second confirmation while wakes
are off/paused; autonomous contextual follow-up cannot substitute a passive
alarm. Native manual management and existing reminder delivery are unchanged.

Create deduplicates by source session plus tool-call ID (desktop: stable request
ID), checking the original payload fingerprint before future-time validation.
Retrying a lost registration response after its deadline returns the same row.
A different payload under that key fails. Model-issued fresh tool calls are new
registration keys; the assistant must inspect list before uncertain retries.

Update/cancel require row ID and optimistic revision, and only apply while
scheduled. A repeated cancellation is harmless. Once delivery intent is durable,
editing/cancellation is rejected rather than pretending an in-flight append was
withdrawn. Retrying an already-applied edit may return a revision conflict; list
provides the authoritative state and prevents silent overwrite.

Before appending, persist `delivering`, delivery start time and stable message ID
`assistant-reminder:<uuid>`. Reopening resumes that intent using the same ID; Host
append deduplicates the durable message. On success mark delivered. On failure,
persist the failure count and exponential retry deadline (30 seconds initially,
15-minute cap); the fifth failure stops automatic attempts. Failed rows remain
visible; inspect the chat before creating a replacement because a lost Host reply
may leave a durable message despite an uncertain local outcome.

`delivered` means a local chat append was acknowledged, **not** user visibility,
read acknowledgement or guaranteed OS notification. No model is called on due
or recovery. Overdue reminders are delivered at the next available tick, with
original due time and a late label when at least one minute overdue. App exit,
sleep, shutdown or unavailable Host prevents punctual delivery; no wake/cloud
service is introduced. File sync/rename and ID reuse do not claim resilience to
all filesystem/power-loss failures or exactly-once external side effects.

## Presentation

Tasks and Reports includes a reminder section with local date/time, status,
create/edit/cancel controls, stale-edit protection and failed-delivery guidance.
A dedicated post-persistence renderer event merges by message ID and raises a
bounded, deduplicated in-app toast. It never switches pages, starts a model turn,
changes running flags, clears approvals or replaces a streaming message. A closed
renderer may miss the event, but reopening reads the durable chat/history.
Native push notifications and mobile reminder management are out of scope.

## Verification

Core tests use real temporary files and a controlled clock; controller tests
exercise owner checks, Host-only scheduling and reset guards; Host/runtime policy
tests exercise tool authorization. Renderer tests include the production event
reducer with a concurrent streaming answer. An isolated browser fixture mounts
the production reminder component and exercises create/edit/cancel. These are
not substitutes for packaged Electron, real-model time interpretation, physical
sleep/wake or manual user acceptance. See the one-shot reminder section in the
E2E test plan for those remaining checks.
