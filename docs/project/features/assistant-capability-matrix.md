# Personal assistant capability matrix

### Checking off a delivered reminder

Each recurring plan keeps its own identity, even when another has the same
name. A check-in or opt-in applies only to the delivered occurrence, not to
the following day. Existing reminders keep their scheduled times.

Choose **Skip this time** on a delivered reminder to stop prompts for that
occurrence without adding a check-in. The choice is shared with your paired
phone. You can still check in if you finish later. The next reminder and
its follow-up settings stay unchanged.

Use the check-in button on an ordinary reminder in chat, the desktop popover,
or a paired phone. Click again to undo. Each occurrence is independent; a
check-in does not cancel tomorrow's reminder or change its schedule. Counts
reflect matching text among retained deliveries for this assistant, not a
lifetime streak. Refresh after reconnecting. If another device changed the
entry first, review the refreshed state before trying again. Device-only
marks from older versions are not imported. Reports and deliveries no longer
in the active assistant's reminder history cannot be edited.

### Following up on future occurrences

Open a scheduled recurring reminder on desktop or mobile and confirm the
series option separately. Existing plans default to off. Each eligible delivery
gets its own check-in and at most two follow-ups in the same assistant chat:
30 and 110 minutes after delivery, with a hard stop at 120 minutes. No new
channel or model is involved. A window reaching local midnight is skipped;
automatic reminders pause outside the confirmed desktop time zone.
Checking off or muting one occurrence does not turn off tomorrow's plan.
Turn off the series to stop its automatic follow-ups without cancelling the
reminder. Changing its time, text or recurrence requires fresh consent.

### Following up on this occurrence only

Follow-up is off by default. Confirm it on a delivered, unchecked reminder to
receive up to two more notifications, 30 and 110 minutes after confirmation.
The window closes after two hours and cannot start across desktop-local
midnight. Deferring sets the next check to ten minutes from now instead of
creating another reminder. Stop affects only this occurrence. Checking off on
either device ends follow-up, even if you undo the check-in. Dismissing a
notification is not a check-in. After sleep, only the last due round is shown;
nothing is sent past the cutoff. After an interruption, an outstanding message
can still appear in chat without a second system alert. Removing a delivered
follow-up does not bring it back. Follow-up uses no model and never enrolls
tomorrow's reminder.

Status checked on 2026-12-15 against the current source, feature notes, and accepted assistant ADRs. This document is the concise source for current product capability; historical milestone notes in `assistant-task-core-status.md` explain how the implementation evolved.

| Area | Implemented | Current limits and validation state |
| --- | --- | --- |
| Assistant identity | Host-owned persistent identity and a desktop assistant entry with coordinator-specific tool policy. | Desktop-local operation. Packaged and real-model acceptance remains separate from source-level tests. |
| Interaction cards | Question cards through `asktool`, durable task proposals with explicit confirmation, task status/report projections, permission cards, and reminder management. | Answers to clarification cards do not authorize execution, permissions, scheduling, or spending. |
| User memory | Host-owned session, daily, project, and global records. The memory manager supports source review, editing, deletion, and confirmation for global decisions and unresolved candidates. | Compaction reconciliation accepts only confirmed decisions, preferences, and unresolved open items, preserving evidence and uncertainty; global preferences are saved directly to the profile while other global kinds use confirmation. It runs before checkpoint installation and does not block compaction; active memory saves remain the primary path for sessions that never compact. |
| User profile | The personal assistant can summarize confirmed global records on request and preserves source attribution. | No idle profile digest or profile-specific RPC exists. Explicit global preferences are saved directly to the profile; global decisions, unresolved items and other long-term candidates use confirmation, while project and session candidates are Host-validated before writing. |
| Task tracking | Persistent assistant tasks, scoped authorization, worker receipts, per-occurrence result verification in task detail and paged history (independent of chat delivery), completion only with a recorded result summary (missing results keep the original receipt pending and hold recurring dispatch), task status projection, and one-shot scheduled reports. The local controller checks task state on its timer and publishes meaningful state changes to the UI. | There is no independent review stage and no manual acceptance step; the user inspects the worker session when needed. State changes do not automatically start a model turn. Autonomous event-triggered follow-up and recurring schedules are not implemented. |
| Reminders | Local one-shot reminders and one-shot progress reports, with persistence, retry, and restart recovery. | The desktop process must be available to deliver. No daily, weekly, or cron recurrence exists. |
| Cross-session coordination | Existing Session Orchestrator sessions can be delegated to and followed through their receipts. | There is no verified cross-product Codex dispatch and result-recovery path in the current assistant flow. |
| Cloud execution | None in the personal-assistant runtime. | Work does not continue after the local desktop host is unavailable. |

## Recommended order

1. Keep the profile a projection of confirmed global memories. Add a direct, understandable path to review and correct those records, without introducing a stale marker that reuses an unrelated memory status.
2. Close the correction loop so a newer explicit user correction outranks older profile entries, shows its source, and remains pending until confirmation.
3. Add bounded event-driven task follow-up using existing task authorizations and receipts. State changes may trigger a coordinator check only inside the already authorized task scope.
4. Unify assistant identity, task status, and result recovery across entry points, then add Codex dispatch.
5. Revisit cloud execution after defining device priority, runtime cost, authorization, and recovery behavior.

Recurring reminders and autonomous task follow-up are separate capabilities. A recurring reminder fires on a fixed schedule; event-driven follow-up reacts to validated task state. Neither should imply broader execution authority.
