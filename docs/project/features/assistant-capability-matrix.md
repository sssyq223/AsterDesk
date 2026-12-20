# Personal assistant capability matrix

Status checked on 2026-12-15 against the current source, feature notes, and accepted assistant ADRs. This document is the concise source for current product capability; historical milestone notes in `assistant-task-core-status.md` explain how the implementation evolved.

| Area | Implemented | Current limits and validation state |
| --- | --- | --- |
| Assistant identity | Host-owned persistent identity and a desktop assistant entry with coordinator-specific tool policy. | Desktop-local operation. Packaged and real-model acceptance remains separate from source-level tests. |
| Interaction cards | Question cards through `asktool`, durable task proposals with explicit confirmation, task status/report projections, permission cards, and reminder management. | Answers to clarification cards do not authorize execution, permissions, scheduling, or spending. |
| User memory | Host-owned session, daily, project, and global records. The memory manager supports source review, editing, deletion, and confirmation for global decisions and unresolved candidates. | Compaction reconciliation accepts only confirmed decisions, preferences, and unresolved open items, preserving evidence and uncertainty; global preferences are saved directly to the profile while other global kinds use confirmation. It runs before checkpoint installation and does not block compaction; active memory saves remain the primary path for sessions that never compact. |
| User profile | The personal assistant can summarize confirmed global records on request and preserves source attribution. | No idle profile digest or profile-specific RPC exists. Explicit global preferences are saved directly to the profile; global decisions, unresolved items and other long-term candidates use confirmation, while project and session candidates are Host-validated before writing. |
| Task tracking | Persistent assistant tasks, scoped authorization, worker receipts, terminal completion with the recorded summary, task status projection, and one-shot scheduled reports. The local controller checks task state on its timer and publishes meaningful state changes to the UI. | There is no independent review stage and no manual acceptance step; the user inspects the worker session when needed. State changes do not automatically start a model turn. Autonomous event-triggered follow-up and recurring schedules are not implemented. |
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
