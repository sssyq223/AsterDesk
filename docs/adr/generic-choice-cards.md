# Generic choice cards through asktool

Status: accepted for implementation, 2026-10-31.

## Decision
Extend AskToolQuestion additively with optional optionDetails. Keep options as strings and answers unchanged. Each detail binds to an exact unique option label and may contain a description, imageUrl, sourceUrl and bounded label/value facts. This is a reusable comparison interaction, not a shopping schema or a replacement for task tracking.

The shared QuestionCard renders the same component on desktop and remote web. Research stays in workers; the assistant presents verified candidates through asktool. Missing information is explicit. No generated price, availability, source URL or image claims.

Runtime validation rejects invalid/unknown actions, mismatched or duplicate labels, excessive metadata and unsafe URLs. Explicitly opening the comparison dialog authorizes automatic inline loading of the visible candidate's validated HTTPS image, with no referrer. Switching candidates loads only the current image; collapsed stacks never fetch images and hidden candidates are not prefetched. There is no separate Load image button. Failure preserves text, facts, links and selection; image viewing is independent of disabled answer controls. HTTP(S) sources open separately with noopener/noreferrer. No image proxy, credential store, arbitrary button callbacks, hidden purchase actions or new execution permission grants.

Selection returns a preference only, via the existing session-scoped request resolution. Consequential operations still require their own explicit authorization and concrete parameters. Existing skip, custom answer, decline, queue, cancellation and request lifecycle remain unchanged. This does not add durable pending-request recovery across application restart or a persistent catalogue; completed asktool details remain governed by existing tool-result persistence.

## Compatibility and limits
Old text-only calls remain valid. Old renderers ignore optional metadata and show options. At most 12 detail entries, 600 description characters, six facts (40/160 characters), and 2048-character URLs. Live external content is untrusted and may change. No new task IDs or cross-session authority are inferred from cards. First version covers generic choice interactions only; todo/result/transaction cards are not implemented.

## Verification
Shared validation tests; runtime request/result roundtrip and unsafe-input rejection; isolated production React fixture at desktop/mobile widths for link isolation, zero collapsed image requests, automatic visible-image loading on open/navigation, image failure/reopen/read-only behavior, single/multiple/custom answers, skip and submission. Installed application, real model selection, shopping sites and purchases require separate acceptance.


## Presentation update: stacked preview and modal comparison

Rich questions use a compact collapsed preview with decorative right-offset paper layers and candidate count. Opening the preview is explicit. A centered accessible dialog shows one candidate at a time with previous/next controls and position; long details may scroll internally, not stack all candidates vertically. Plain text questions keep their existing presentation.

Navigation is separate from selection and submission. Closing with Escape or the close control dismisses the dialog, not the question; draft selections survive reopening for the same request. Custom answers, single/multiple selection and multi-question progression remain supported. The dialog must restore focus, contain keyboard focus, clean up background scroll locking and fit narrow viewports. Arrow shortcuts must not intercept editing controls. Decorative layers are not interactive. Reduced-motion preferences are respected.

This changes presentation and the image privacy boundary: the user's explicit opening authorizes visible-image requests, rather than a separate opt-in button. It adds no tool schema, purchasing action or execution permission. Links remain isolated from selection. Test the collapsed preview and dialog with production styling on desktop/mobile widths and light/dark themes, including close/reopen, focus, disabled state and request changes.
