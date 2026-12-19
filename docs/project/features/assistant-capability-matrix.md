# Personal assistant capability matrix

Status checked on 2026-12-15 against the current source, feature notes, and accepted assistant ADRs. This document is the concise source for current product capability; historical milestone notes in `assistant-task-core-status.md` explain how the implementation evolved.

| Area | Implemented | Current limits and validation state |
| --- | --- | --- |
| Assistant identity | Host-owned persistent identity and a desktop assistant entry with coordinator-specific tool policy. | Desktop-local operation. Packaged and real-model acceptance remains separate from source-level tests. |
| Interaction cards | Question cards through `asktool`, durable task proposals with explicit confirmation, task status/report projections, permission cards, and reminder management. | Answers to clarification cards do not authorize execution, permissions, scheduling, or spending. |
| User memory | Host-owned session, daily, project, and global records. The memory manager supports reviewing sources, accepting or rejecting candidates, editing, and deleting records. | The assistant memory manager now has a cross-source profile view backed by active, undeleted global records. It supports edit and soft-delete, with source attribution and existing candidate confirmation. There is no standalone screen or profile-specific stale marker. Global changes proposed by a model require user confirmation. Workers cannot read assistant-profile records. |
| User profile | The personal assistant summarizes confirmed global records on request. Its memory manager provides a cross-source view with edit, soft-delete, source review and existing candidate confirmation. Explicit corrections take precedence in the current conversation while stable memory candidates await confirmation. | Only the personal assistant receives profile-specific instructions or presents the overview. The optional idle review suggests explicit preferences from eligible personal assistant turns. Workers cannot read accepted assistant-profile records. Prompt behavior is not yet validated with a real model. No autonomous overwrite or worker transcript scan occurs. |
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
