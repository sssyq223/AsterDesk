# Personal assistant capability matrix

### Natural follow-up source and result foundation

Trusted direct owner inputs have a separate host-persisted source receipt.
Desktop admission uses a process-local IPC marker; remote admission requires an
authenticated owner connection. Generic/plugin messages, automation, replay and
command expansions do not qualify. Existing history is not backfilled and
retries cannot upgrade old messages. These receipts do not authorize natural
follow-ups. A separate default-off Host authorization now supports versioned
per-session consent and a Host-owned new-input watermark. Revocation, re-enable
and history edits invalidate old revisions; restart preserves consent state.
The private authorization APIs have no user-facing opt-in control yet.
Schema v45 now persists epoch-fenced idle cursors, atomically registers trusted
input, reconciles on restart, and exposes bounded private work discovery. Schema
v46 adds a private, quote-validated candidate ledger and atomic bounded result
checkpoints, including explicit no-candidate results and restart-safe retries.
Candidates remain untrusted review proposals. Automatic extraction, semantic
promotion, an opt-in UI and proactive delivery remain disabled.

### Checking off a delivered reminder

Each recurring plan keeps its own identity, even when another has the same
name. A check-in or manual follow-up opt-in applies only to its delivered occurrence, not to
the following day. Existing reminders keep their scheduled times.

Choose **Skip this time** on a delivered reminder to stop prompts for that
occurrence without adding a check-in. The choice is shared with your paired
phone. You can still check in if you finish later. The next reminder and
its follow-up settings stay unchanged.

Use the check-in button on an ordinary reminder in chat, the desktop popover,
or a paired phone. Click again to undo. Each occurrence is independent; a
check-in does not cancel tomorrow's reminder or change its schedule. Counts
use retained authoritative feedback matched to individual deliveries and their
owner-scoped `seriesId`, never equal display text. Completed, skipped and
unconfirmed totals exclude missing records and are not lifetime statistics.
Refresh after reconnecting. If another device changed the
entry first, review the refreshed state before trying again. Device-only
marks from older versions are not imported. Reports and deliveries no longer
in the active assistant's reminder history cannot be edited.

### Following up on future occurrences

Open a scheduled recurring reminder on desktop or mobile and confirm the
series option separately. Existing plans default to off. Each eligible delivery
gets its own check-in and configurable one/two-round follow-ups in the same
assistant chat. Defaults are 30/110 minutes after actual `deliveredAt`, with a
120-minute cutoff. Automatic enrollment skips windows crossing desktop-local
midnight. No new channel or model is involved;
automatic reminders pause outside the confirmed desktop time zone.
Checking off or muting one occurrence does not turn off tomorrow's plan.
Turn off the series to stop its automatic follow-ups without cancelling the
reminder. Changing its time, text or recurrence requires fresh consent.

### Following up on this occurrence only

Follow-up is off by default. Confirm it on a delivered, unchecked reminder to
receive one or two more notifications. Manual timing starts at the action's
`now`, not the original delivery. Default offsets are 30/110 minutes with a
120-minute cutoff; manual start rejects a window crossing desktop-local midnight.
Deferring sets the next check to ten minutes from now instead of
creating another reminder. Stop affects only this occurrence. Checking off on
either device ends follow-up, even if you undo the check-in. Dismissing a
notification is not a check-in. After sleep, only the last due round is shown;
nothing is sent past the cutoff. After an interruption, an outstanding message
can still appear in chat without a second system alert. Removing a delivered
follow-up does not bring it back. Follow-up uses no model and never enrolls
tomorrow's reminder.

### Managing a recurring goal

Desktop and phone group by stable owner-scoped `seriesId`; every occurrence
retains independent `messageId` and feedback. Both distinguish current delivery
status from the next scheduled item. Edit the schedule or confirm stop-plan
separately from stopping one occurrence's prompts or disabling future-series
consent. Editing or cancelling revokes future-series consent and fences its
linked automatic windows, without erasing delivered messages or stopping
independent manually started windows.

An enabled series can be edited with explicit different settings and the current
revision. Replacement atomically ends its old grant-linked active/pending windows;
only future deliveries use the new settings, without restarting this occurrence.
Desktop shows scheduler time zone and a follow-up timing preview. Phone snapshots
add optional `timeZone`, reminder `seriesId`/`messageId` and feedback `seriesId`.
Old Hosts without configuration capability receive no settings and retain basic
actions without an editor.

Settings are `AssistantFollowUpSettings`: `rounds: 1 | 2`; integer `firstMinutes`,
`finalMinutes`, `cutoffMinutes` in `5..720`. One round requires final = first;
two require final >= first + 5; cutoff >= final + 5. Defaults are `2/30/110/120`,
not fixed windows. Snooze cannot extend cutoff or cross midnight. One round emits
only final round `2`, with `followUp.rounds: 1` and no `skippedFirst`, including
after early snooze. Only `start` or series `enabled: true` may include settings;
other actions/disabling omit them, including null. Host lists expose outer
`configurable: true` even empty and entries also expose it. The phone contract
includes `snapshot.checkInsConfigurable`. Current integration gap: Main drops the Host's
outer capability result and the remote snapshot producer does not yet populate
that field, so empty-list configuration discovery is not complete.

Host feedback/receipts are v40, series grants v41 and request settings v42.
Reminder scheduling remains JSON. A2 natural-language revisits, A3 general
commitments and full business-data SQLite migration remain incomplete. These
capabilities do not constitute test execution or acceptance PASS evidence.

Status checked on 2026-12-31 against the current source, feature notes, and accepted assistant ADRs. This document is the concise source for current product capability; historical milestone notes in `assistant-task-core-status.md` explain how the implementation evolved.

| Area | Implemented | Current limits and validation state |
| --- | --- | --- |
| Assistant identity | Host-owned persistent identity and a desktop assistant entry with coordinator-specific tool policy. | Desktop-local operation. Packaged and real-model acceptance remains separate from source-level tests. |
| Interaction cards | Question cards through `asktool`, durable task proposals with explicit confirmation, task status/report projections, permission cards, and reminder management. | Answers to clarification cards do not authorize execution, permissions, scheduling, or spending. |
| User memory | Host-owned session, daily, project, and global records. The memory manager supports source review, editing, deletion, and confirmation for global decisions and unresolved candidates. | Compaction reconciliation accepts only confirmed decisions, preferences, and unresolved open items, preserving evidence and uncertainty; global preferences are saved directly to the profile while other global kinds use confirmation. It runs before checkpoint installation and does not block compaction; active memory saves remain the primary path for sessions that never compact. |
| User profile | The personal assistant can summarize confirmed global records on request and preserves source attribution. | No idle profile digest or profile-specific RPC exists. Explicit global preferences are saved directly to the profile; global decisions, unresolved items and other long-term candidates use confirmation, while project and session candidates are Host-validated before writing. |
| Task tracking | Persistent assistant tasks, scoped authorization, worker receipts, per-occurrence result verification in task detail and paged history (independent of chat delivery), completion only with a recorded result summary (missing results keep the original receipt pending and hold recurring dispatch), task status projection, and one-shot scheduled reports. The local controller checks task state on its timer and publishes meaningful state changes to the UI. | There is no independent review stage and no manual acceptance step; the user inspects the worker session when needed. State changes do not automatically start a model turn. Autonomous event-triggered follow-up and recurring schedules are not implemented. |
| Reminders | Local one-shot and daily/weekly/monthly recurring reminders, grouped goal management and configurable explicit follow-ups, plus one-shot progress reports, with persistence, retry and restart recovery. | The desktop process must be available to deliver. No arbitrary cron recurrence, A2 natural-language revisit or A3 general commitment engine is implied. |
| Cross-session coordination | Existing Session Orchestrator sessions can be delegated to and followed through their receipts. | There is no verified cross-product Codex dispatch and result-recovery path in the current assistant flow. |
| Cloud execution | None in the personal-assistant runtime. | Work does not continue after the local desktop host is unavailable. |

## Recommended order

1. Keep the profile a projection of confirmed global memories. Add a direct, understandable path to review and correct those records, without introducing a stale marker that reuses an unrelated memory status.
2. Close the correction loop so a newer explicit user correction outranks older profile entries, shows its source, and remains pending until confirmation.
3. Add bounded event-driven task follow-up using existing task authorizations and receipts. State changes may trigger a coordinator check only inside the already authorized task scope.
4. Unify assistant identity, task status, and result recovery across entry points, then add Codex dispatch.
5. Revisit cloud execution after defining device priority, runtime cost, authorization, and recovery behavior.

Recurring reminders and autonomous task follow-up are separate capabilities. A recurring reminder fires on a fixed schedule; event-driven follow-up reacts to validated task state. Neither should imply broader execution authority.
