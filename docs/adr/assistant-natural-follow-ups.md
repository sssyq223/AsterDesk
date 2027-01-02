# ADR assistant-natural-follow-ups: Opt-in personal assistant natural follow-ups

- Status: Retired by schema v49; historical A2 decision retained below
- Date: 2027-01-01

## Retirement (schema v49)

The owner retired the deterministic intention parser and fixed-question sender
in favor of a separately authorized [scheduled model wake](assistant-scheduled-wake.md).
The decisions below describe the former A2 implementation, not an active sender.

Schema v49 backs up v48 storage before transactionally disabling enabled legacy
authorizations, cancelling waiting items and deleting processing cursors. Changed
authorizations/items advance their revisions; repeated retirement is idempotent.
Preview schemas v29/v30 retain their version stamp while active legacy work is
retired. No table is dropped: historical questions, transcripts, trusted owner
inputs, candidate/result receipts, evidence and durable budget records remain.
Legacy consent is never converted into permission for a model request.

The native compatibility adapter accepts only snapshot reads and explicit
`setEnabled:false` with the existing Host compare-and-swap revision. Enable,
complete and cancel are rejected as retired. Snapshot reads retain their public
shape and validated additive metadata; Host returns disabled state, no next
check and no active items. The adapter has no timer, polling or delivery ports;
the former panel, stylesheet and enable/complete/cancel browser fixture are
removed. Real controller polling and native IPC regression tests retain the
snapshot/disable, CAS, identity and async lifecycle protections across restart.
A direct legacy Host tick returns an empty message list instead of resuming
processing. Historical data and the compatibility RPC contracts remain intact.

## Context

The source, consent, idle cursor and candidate ledgers do not by themselves
provide a user-facing follow-up. Delivering additional storage layers without
an opt-in entry, visible state or a testable outcome obscures that distinction.
The owner selected a minimal end-to-end slice, developed with its necessary
backend rather than a general commitment engine.

## Decision

Keep the frozen process boundaries. Rust Host owns consent, trusted evidence,
input checkpoints, promoted follow-up state and durable one-time chat delivery.
Electron Main is the lifecycle and presentation adapter; the renderer supplies
explicit control actions through a native main-window-only IPC boundary.
Neither plugins, remote command handlers nor model tools acquire these controls.
The trusted native adapter resolves the primary assistant identity; the renderer
cannot select another session in a request.

Reuse the existing default-off versioned per-session authorization, validated
owner receipts, ten-minute idle cursor and immutable candidate-result receipts.
Enable starts at the current source watermark: existing history and disabled-
period messages are never backfilled. Source presence does not imply semantic
permission. Promotion has a separate conservative, deterministic gate for short,
explicit low-risk intentions; ambiguous or unsupported text is ignored. No
background model request, new agent loop, memory write or worker dispatch occurs.

Show the opt-in and pending/terminal items in a dedicated natural-follow-up
panel beside the personal assistant controls. The owner can complete or cancel
an item before it is asked, or disable the whole session. Changing consent,
history or source availability fences stale work. A newer owner input prevents
an older delivery from bypassing unprocessed conversation.

Ask only once, as a static generic message in the same assistant transcript.
Do not quote the owner's intention in a system notification; this increment
sends no system notification at all. The normal target is thirty minutes after
Host receipt, never before ten minutes of quiet. Main additionally requires an
idle assistant, desktop-local daytime and priority for ordinary reminders.
Undated expired work is not chased across days. Explicit tomorrow plans use
the persisted target day's 18:00-21:00 window, never a later-day catch-up. `asked` is terminal for delivery: no
reply does not enqueue another question, and deleting a message does not rearm it.

A SQLite schema increment, migration backup, per-item revisions and a durable
message identity support cancellation races and restart recovery. JSONL and
index persistence follow the existing rollback/recovery boundary. A model-
proposed candidate alone never authorizes this path.

## Second-slice continuity decision

Keep one pending intention per assistant. An unrelated trusted message is a
processing barrier, not evidence of cancellation or completion. Process the
bounded batch in order, retain the original source and validate affecting
corrections. Only closed-vocabulary, unambiguous corrections change that item.
Persist resolved dates and the source-local zone; do not reinterpret relative
dates after restart. Retain the first slice's same-day expiry for undated text.

Keep rate accounting independent of cascading source/delivery history: one
natural question per local day, with a sixty-minute absolute minimum gap,
transactionally committed with a successful chat append. This prevents restart,
re-enable or deletion from silently granting another question. It is deliberately
not a general cross-feature or plugin budget. Additive snapshot metadata lets
the panel explain timing without allowing the renderer to choose authority.

## Alternatives

- A general model extractor plus commitment/condition engine: postponed. It adds
  cost, sensitive-topic judgment, broader semantics and a substantially larger
  acceptance surface before the owner can try a first useful result.
- Reuse ordinary reminders as automatic sends: rejected. Those reminders are
  user-scheduled alarms with distinct consent, feedback and recurrence rules.
- A renderer-owned timer or JSON-only follow-up queue: rejected. It would make
  restart, revocation and source validation depend on stale UI state.

## Consequences

This is deliberately narrower than understanding arbitrary conversation. Users
see the supported examples and timing before opting in. The desktop must remain
available; there is no cloud/headless guarantee, phone control, external channel,
independent task review or general long-term goal engine. Verification must cover
the actual opt-in-to-question path, not just storage helpers.

See [feature and manual acceptance guide](../project/features/assistant-natural-follow-ups.md).
