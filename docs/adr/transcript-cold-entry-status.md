# ADR: Truthful cold transcript entry status

- Status: Accepted

## Context

Entry preparation already waits for the primary history read, bounded short-page
prefill and stable geometry. Its measurement state no longer paints the removed
synthetic skeleton, so empty cold entries and intermediate page commits were
visible. Warm panes must not lose readable content to another loading overlay.

## Decision

Latch cold presentation only on the first mount with no renderable entries,
known durable history and an active primary read, excluding reading/search.
Keep the real transcript mounted and measurable with `visibility: hidden` on
its content, with one localized `chat.loadingSession` status outside the log.
The scroll surface remains available to reader input. Preparation's existing
reveal action releases the latch immediately, including reader takeover; there
is no cold fade, timer or second reveal. Search/reading navigation releases it
permanently. Selection, runs, revalidation and warm pane reveals never re-arm it.

## Consequences and verification

Page budgets, model data and persistence are unchanged. This is not an image
placeholder fix or a promise to mount the complete durable transcript. Existing
warm measurement and floating-control gating remain separate from concealment.

`apps/desktop/test/transcript-cold-entry.test.mjs` executes the production latch
and preparation for cold primary reads, short/long page chains, ownership
release and no-reentry cases, and server-renders the real transcript for cold,
warm, new, reading and search mounts. The no-skeleton assertions remain intact.
These isolated tests do not establish browser paint timing or live-user E2E.
A browser acceptance check should hold each primary/prefill response, confirm
one status with measurable hidden rows, then one non-fading bounded reveal;
repeat a warm mount/reveal/revalidation and reader takeover without concealment.
