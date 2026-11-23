# ADR: Generic choice cards through asktool

- Status: Accepted for implementation, 2026-10-31.

## Context

Text-only asktool options do not carry the descriptions, images, sources and
bounded facts needed to compare researched candidates. The shared question
interaction needs reusable comparison metadata without introducing a shopping
schema, a task catalogue or execution authority.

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

Desktop scope correction (2026-11-10): the host explicitly selects inline choices
for ordinary conversations, including non-project chats. Personal-assistant
conversations may use the rich comparison presentation. Metadata alone must not
promote a desktop question into the assistant layout. The shared renderer keeps
its comparison default for existing remote callers and read-only decision
receipts; the desktop Composer passes its established assistant presentation.

Rich questions use a compact collapsed preview with decorative right-offset paper layers and candidate count. Opening the preview is explicit. A centered accessible dialog shows one candidate at a time with previous/next controls and position; long details may scroll internally, not stack all candidates vertically. Plain text questions keep their existing presentation.

Navigation is separate from selection and submission. Closing with Escape or the close control dismisses the dialog, not the question; draft selections survive reopening for the same request. Custom answers, single/multiple selection and multi-question progression remain supported. The dialog must restore focus, contain keyboard focus, clean up background scroll locking and fit narrow viewports. Arrow shortcuts must not intercept editing controls. Decorative layers are not interactive. Reduced-motion preferences are respected.

This changes presentation and the image privacy boundary: the user's explicit opening authorizes visible-image requests, rather than a separate opt-in button. It adds no tool schema, purchasing action or execution permission. Links remain isolated from selection. Test the collapsed preview and dialog with production styling on desktop/mobile widths and light/dark themes, including close/reopen, focus, disabled state and request changes.


## Viewport-safe comparison layout (2026-11-05)

The expanded header contains only the question and an unobtrusive close control. Previous/next buttons flank the candidate reading surface; position is secondary footer text, not a second header row. Images, descriptions, facts and source links stay expanded without additional disclosures. The collapsed preview fills its Composer track instead of retaining a narrower left-aligned 520px cap.

The native top-layer dialog explicitly owns fixed positioning, all four insets, automatic margins and viewport-constrained dimensions. Normal windows keep independently scrollable candidate content and a reachable action dock; short landscape/keyboard-constrained windows use one dialog scroll surface. Long option labels wrap rather than being clamped. Existing semantic tokens, focus behavior, answer lifecycle and HTTPS/no-referrer image boundary are unchanged.

Verification uses the production global stylesheet (including resets), assistant-conversation and Composer ancestors. The browser fixture also accepts ASTERDESK_PRODUCTION_CSS for an extracted shipped renderer stylesheet, overlaying only this component's rich-choice rules. Assert viewport centering, all bounds, side navigation, nonoverflowing content and reachable footer controls at 1311x800, 930x575, 390x600 and 700x320 in both themes. Isolated fixture results do not prove the cause or resolution of every installed-runtime offset; installed application acceptance is still separate.


## Historical decision receipts (2026-11-05)

The desktop personal-assistant transcript projects terminal `asktool` rows into compact decision receipts alongside work receipts. Identity is the persisted tool-call/message ID within the current session, never the question wording or a model-generated summary. Clicking opens the original questions, candidate details and recorded answers in a read-only instance of the shared comparison viewer. Browsing candidates/questions and external source links remains possible; editing, submitting, skipping, declining and resolving the original request is impossible from history.

The existing tool-result `details.questions` and `details.answers` are the durable source; no second catalogue, synthetic user message or UI-only answer history is introduced. Rich metadata is revalidated. A bounded display preview must not be interpreted as the original decision: keep a generic receipt and fetch only its exact message on explicit opening via the existing display-only detail hook. Missing or malformed data is shown as unavailable, not silently omitted or reconstructed. Failed/interrupted records do not assert successful selection. Legacy all-null answers conflate skipping, declining and cancellation; label them neutrally as no recorded selection, never infer explicit refusal. Pending questions continue to use the live Composer interaction.

This integration covers the desktop assistant presentation; ordinary Agent and remote history retain their existing tool-result views. It does not add pending-question recovery across restart. Previously persisted complete decisions can be replayed on revisit/reload without issuing an asktool call. External images remain live URLs (not archived pixels), and only the explicitly opened current candidate may fetch its validated HTTPS image with no referrer. Original source text and answers are immutable snapshots, not proof that prices or availability remain current.

### Receipt geometry (2026-11-05)

A settled decision receipt is a **content-width pill**, not a full-bleed card. It shares one geometry contract with the work/delegation receipt it sits beside: `border-radius: var(--radius-2xl)`, `9px 14px` padding, `var(--text-base)`, `9px` gap, `1px solid var(--ds-border-subtle)`, `var(--ds-bg-primary)` surface, and a `340px` cap on the title before ellipsis. Both rows derive their width from content, so the left edge is flush with the prose column and the right edge stops at the text.

A `width: 100%` receipt is a defect: it makes a one-line acknowledgement paint across the whole transcript band and visually outweigh the prose it refers to. The live pending question in the Composer keeps its own full-width docked surface — that is a different object answering a different need, so the two must not be conflated when restyling either one.


## Compact comparison with one scroll surface (2026-11-05)

This supersedes the internal-detail scrolling/action-dock guidance above for both live questions and read-only receipts. The candidate title spans the reading surface; at viewport widths of at least 680px the contained image and description/facts/source occupy two stable columns. Narrower viewports stack them. Compact semantic-token spacing and a 200px image-height limit preserve the entire image with `object-fit: contain`, never crop it.

The native dialog sizes to its content, remains centered and viewport-bounded, and alone scrolls when content is genuinely long or the viewport is short. Header, candidate detail and footer have natural heights and visible overflow, not independent scrollbars or fixed-height clipping. Side arrows stay beside the candidate and navigation resets the dialog's scroll position. Ordinary three/six-fact fixtures fit without scrolling at 1311x800 and 930x575; long content remains fully available through outer scrolling. Header-only question/close, immutable history, source isolation and current-candidate-only image privacy are unchanged.
