# ADR ordered-assistant-display-blocks: Preserve assistant block display order

- Status: Accepted
- Date: 2027-01-01
- Amends: [Turn process and thinking presentation](turn-process-and-thinking-display.md)
- Related: [Provider-hosted web search](0297-provider-hosted-web-search-adapter-capability.md)

## Context

A single provider assistant response can contain text, hosted search, reasoning,
more text, and another search before its final text. Flattening text and then
rendering every search before that text moves the opening response below the
tools and joins intermediate prose to the answer. Separate updates for search
and preceding text also create an inconsistent streaming frame.

## Decision

Add optional `UiMessage.assistantParts` display metadata: ordered text/thinking
UTF-16 ranges into the unchanged flattened fields, and normalized hosted-search
round IDs. The Runtime captures these from provider content and publishes text,
search state and ranges atomically. Delta slimming/coalescing retains the range
table. The Host persists it as an additive assistant-only canonical JSONL block;
editing or truncating the source text invalidates it. No SQL migration is needed.

The Renderer validates coverage and projects distinct display slices without
changing the source message identity or duplicating source-level actions. Live
and expanded prose stays at its actual position before/between/after search
rows. A completed collapsed turn hides intermediate prose and tools together,
leaving only the trailing conclusion. Thinking retains the existing visibility
preference and never becomes answer prose.

Older rows may recover display positions from `providerReplay` only when its
text/thinking exactly matches the visible fields and every normalized search
round is covered once. The Host derives safe ranges before stripping replay
from intact display reads, without rewriting old canonical storage. Invalid or
unavailable metadata uses the legacy layout. Only safe ranges and round IDs
reach the projection; raw wire blocks and provider signatures are not rendered.
This metadata never supplies model context and does not change replay,
execution, cancellation, usage or stop semantics.

## Consequences

Existing content and provider replay remain byte-for-byte compatible. Old readers
ignore the additive block; new readers still accept rows without it. Source-level
copy, quote, search, feedback and message identity remain attached to the original
row. Display ordering is no longer inferred from the flattened text or arrival
speed of independent UI elements.

## Validation

Shared tests cover normalization, UTF-16 boundaries, malformed/legacy metadata,
wire slimming, coalescing and resets. Runtime public prompt tests use a synthetic
provider stream and exercise live transport plus completed/aborted snapshots.
Renderer component tests cover live ordering, completed collapse showing only
the conclusion, disclosure expansion and JSON remount; Host tests cover canonical
persistence, reopening and invalidation.
Native Desktop acceptance is tracked separately in the E2E plan.
