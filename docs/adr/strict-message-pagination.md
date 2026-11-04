# ADR: Restore pre-budget ten-conversation pagination

- Status: Accepted; replaces the abandoned strict physical-message proposal

## Context

Commit `8ff75f521` (2026-10-29 20:17) introduced ordinary UI history budgets
of 512 KiB and 256 physical records. Its parent requested ten complete
conversation groups without either budget. The requested rollback restores
that policy, not a new ten-physical-record protocol.

## Decision

Selection, hover prefetch, older history, action recovery, native stop refresh,
Sidebar lookup, side-question preview, and the Main fork response request
`conversationLimit: 10` without `historyByteBudget` or `historyRecordBudget`.
Pages contain ten whole groups, or all remaining groups; long text or tool-heavy
groups do not shrink the page. There is no `strictMessageLimit` API or host change.

`TRANSCRIPT_CONVERSATION_PAGE_SIZE` remains 10; explicit/forward windows remain
100 and search windows remain 60. Display previews retain 64 KiB ordinary text
and 4096 tool content, with exact full details fetched on demand.

Idle cache/paint-ahead uses the original whole-group bounding helper. Running
turns and already loaded warm reading history remain visible. Physical cursors,
search, navigation ownership, hydration, and mutation/model reads are unchanged.
Legacy optional budget RPC support remains available to explicit callers.

## Validation

Synthetic short, long, and mixed 23-group histories page 10/10/3, including
pages exceeding 512 KiB and 256 records. A single 1,201-record group stays whole.
Store tests cover live output and retained reading history. Validation uses no
real sessions, databases, models, or running desktop and performs no packaging.
