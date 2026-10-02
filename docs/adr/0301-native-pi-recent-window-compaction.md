# ADR 0301: Combine PI rolling summaries with PI-Desktop compaction recovery

- Status: Accepted
- Date: 2026-10-01
- Deciders: AsterDesk core
- Decision: D600
- Amends: ADR 0049, ADR 0064, ADR 0136, ADR 0282

## Context

AsterDesk 0.16.2 used PI-Desktop's Codex-shaped checkpoint preparation. A
successful checkpoint summarized the entire compacted range and retained only
the latest user message for an active turn; a completed turn retained nothing.
When summary generation failed, recovery also selected user messages only.

That shape keeps task boundaries simple, but it is too lossy for long coding
turns. Recent assistant decisions, tool calls, file contents, command results,
and test evidence disappear as first-class context. A weak or failed summary
then leaves the continuing model with an old summary and one recent request.
Real sessions consequently repeated earlier investigation, reopened resolved
screenshots, and stopped making code changes after several checkpoints.

Native PI-Agent already solves the successful case differently: it updates a
rolling summary of older history and carries a bounded continuous recent window
as provider messages. Newer PI-Desktop revisions add complementary recovery:
provider-valid recent-window fallback, summary retries, and chunked summary
requests for ranges too large for one prompt. AsterDesk also has background
checkpoint preparation and atomic installation that neither policy replaces.

## Decision

1. The default `summary` family uses native PI's division of context. Older
   history updates the rolling summary; a bounded recent window remains as real
   user, assistant, tool-call, and matching tool-result messages.
2. The recent window is selected under `keepRecentTokens`. It drops errored or
   aborted assistant turns and orphan tool results. When one message alone is
   too large, its text is bounded while provider identities and matching tool
   structure remain intact.
3. Both successful and fallback checkpoints record
   `details.retainedTailShape = "recent_window"`. Restoring or switching models
   replays that validated window in order. Older checkpoints keep ADR 0136's
   conservative latest-user normalization.
4. `retainedTailMode` remains meaningful. During an active turn the selector
   guarantees that the latest user goal survives even if a large recent result
   consumes the normal window. A completed-turn window includes coherent
   assistant/tool history, so historical requests are accompanied by their
   outcomes instead of being replayed as naked instructions.
5. If summary generation fails, recovery carries the previous rolling summary,
   a visible recovery marker, and the newest provider-valid window from the
   whole failed range. It never falls back to user messages alone.
6. If a reduced summary prompt still does not fit, the range is divided into at
   most 16 contiguous chunks. Each request updates the preceding rolling
   summary. A single oversized message is marked and truncated rather than
   silently omitted. Only an unplannable range uses deterministic fallback.
7. Background generation remains side-effect free. Context occupancy and the
   active checkpoint change only after the complete checkpoint is validated and
   durably appended, preserving the single UI transition at installation.
8. `fresh_window` remains the explicit no-summary family and retains no recent
   window.

## Consequences

- Long coding turns preserve recent file reads, command results, patches, and
  test evidence without requiring the summary to reproduce them perfectly.
- Repeated compactions update one older-history summary while the recent window
  advances, matching native PI-Agent instead of keeping a fixed tiny context.
- Completed historical tasks stay distinguishable because their assistant
  outcomes and tool evidence travel with their user prompts.
- The installed model context is larger than the former summary-plus-one-user
  shape, but remains bounded by the model-derived recent-window budget.
- Checkpoints created before this ADR remain readable without migration.

## Alternatives

### Keep the PI-Desktop Codex-shaped policy

Rejected because the observed failures arise from making a lossy summary the
only carrier of assistant and tool state.

### Copy Codex compaction exactly

Rejected because Codex also rebuilds around selected user messages plus one
summary. That is a useful interaction reference but does not preserve the
recent tool evidence AsterDesk's long autonomous coding turns need.

### Use native PI-Agent only

Rejected because it does not provide AsterDesk's background preparation,
durable host installation, visible failure recovery, or PI-Desktop's bounded
chunk planner.
