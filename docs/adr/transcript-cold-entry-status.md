# ADR: Truthful cold transcript entry status

- Status: Amended after live blank-history regression feedback (2026-11-03)

## Context

The previous entry preparation combined short-page prefill, stable-geometry
sampling and a cold `visibility: hidden`/inert presentation. Live acceptance
still showed large empty areas or only the latest user message. Isolated
geometry checks did not establish that the complete incident was solved.
Users requested the fixed ten-conversation paging behavior from before the
history byte/record budgets, accepting unequal page heights.

## Decision

Show a localized `chat.loadingSession` status in normal flow only for an
initial empty primary read. Keep the real transcript visible and interactive.
Receiving renderable entries releases the one-time cold status immediately;
a pending older-page read or changing geometry cannot conceal these entries.
Warm reveals, revalidation, and new runs never re-arm the status.

Entry no longer requests up to three prefill pages or waits for stable frames.
Do not create top padding to represent unknown earlier history. Ordinary older
paging can continue through its visible boundary while preserving the body and
reading anchor. Submission-owned 20% positioning and the 80% answer runway are
independent and remain intact, as do dock clearance and manual reader ownership.

## Consequences and verification

No durable history or model context is truncated by these presentation changes.
The fixed paging policy is documented separately in the pagination ADR.

`transcript-cold-entry.test.mjs` and `transcript-page-layout.test.mjs` exercise
primary reads, immediate visibility, delayed older reads, warm reveals and
reader takeover. Browser fixtures must check actual DOM visibility during a
stalled older response, natural short-history height and submission geometry.
Synthetic passes do not establish that every live blank-history cause is fixed.
