# Generic choice cards through asktool

Status: accepted for implementation, 2026-10-31.

## Decision
Extend AskToolQuestion additively with optional optionDetails. Keep options as strings and answers unchanged. Each detail binds to an exact unique option label and may contain a description, imageUrl, sourceUrl and bounded label/value facts. This is a reusable comparison interaction, not a shopping schema or a replacement for task tracking.

The shared QuestionCard renders the same component on desktop and remote web. Research stays in workers; the assistant presents verified candidates through asktool. Missing information is explicit. No generated price, availability, source URL or image claims.

Runtime validation rejects invalid/unknown actions, mismatched or duplicate labels, excessive metadata and unsafe URLs. HTTPS images load only after a user click, with no referrer; failure preserves text/selection. HTTP(S) sources open separately with noopener/noreferrer. No image proxy, credential store, arbitrary button callbacks, hidden purchase actions or new permission grants.

Selection returns a preference only, via the existing session-scoped request resolution. Consequential operations still require their own explicit authorization and concrete parameters. Existing skip, custom answer, decline, queue, cancellation and request lifecycle remain unchanged. This does not add durable pending-request recovery across application restart or a persistent catalogue; completed asktool details remain governed by existing tool-result persistence.

## Compatibility and limits
Old text-only calls remain valid. Old renderers ignore optional metadata and show options. At most 12 detail entries, 600 description characters, six facts (40/160 characters), and 2048-character URLs. Live external content is untrusted and may change. No new task IDs or cross-session authority are inferred from cards. First version covers generic choice interactions only; todo/result/transaction cards are not implemented.

## Verification
Shared validation tests; runtime request/result roundtrip and unsafe-input rejection; isolated production React fixture at desktop/mobile widths for link isolation, image opt-in/failure, single/multiple/custom answers, skip and submission. Installed application, real model selection, shopping sites and purchases require separate acceptance.
