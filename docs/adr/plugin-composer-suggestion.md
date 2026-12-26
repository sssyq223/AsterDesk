# ADR: Permission-gated composer suggestions and visible conversation excerpts

- Status: Accepted
- Date: 2026-12-12

## Context

PI upstream provides a plugin composer suggestion channel and an official
next-message predictor. AsterDesk needs the same small reusable host contract,
with an opt-in plugin triggering suggestions after completed replies.
Previously, background plugins could read only their imported sessions; native
LLM context was limited to an active tool invocation.

## Decision

Adapt the single-suggestion channel from PI commit a6f4ba121. Keep presentation,
visibility, turn freshness and acceptance in the host; the runtime owns prediction sampling. Tab fills a draft and never sends it.

Adopt the upstream `session.read.all` permission name with a deliberately
narrow scope: the local main-window composer registers the visible native
session. Rust remains the owner of persisted session data. Electron validates
project scope and identity before and after asynchronous reads, using bounded
existing host RPCs. Return at most six user/assistant text excerpts of 400 Unicode
characters, scanning the latest 32 records. Do not expose reasoning, attachments,
tool bodies, worker messages, arbitrary session browsing or the full LLM context.
Imported-session permissions retain their existing ownership semantics.

Visibility and suggestion answers are event-aware main-window-only IPC. They
are absent from plugin/internal invoke maps. Reload, renderer death and window
destruction reset visibility and pending offers; new turns and explicit plugin unload
clear suggestions. Request IDs bind replies to pending offers with timeouts.

Ship `pi.tab-prediction` disabled, with predictions separately off by default.
The bundled plugin requests one sample per successful composer-bound turn, at most
three per rolling minute. Model calls may incur provider charges.

### Session-context prediction

A text excerpt loses tool results and changes the request prefix. Use a private
bundled-only operation instead of expanding plugin transcript permissions or
allowing arbitrary completions over hidden context. Main validates installation,
grants, opt-in, the originating project and turn identity. Only the existing session worker may
sample the completed turn; it returns suggestion text, never its input. Reusing
the exact model and prompt prefix favors cache reuse over model overrides.
Since uncached samples can cost more, require fresh consent and skip when no
safe snapshot exists. The public excerpt and composer APIs remain unchanged.

A visibility check at completion discarded valid work on tab switches. Bind the
newest desktop turn to its registered composer instead. Main checks the source
session via summary-only reads before sampling and delivery, even when another
project is frontmost. The suggestion and excerpt grants never authorize background reads.
[Full history](plugin-session-history.md) requires separate consent.
Only a live matching composer may show a line; otherwise save it for authorized
restoration. This avoids retrying a potentially billable request on return.

Keep the last bundled prediction as local presentation state, not a session
message or draft. Store only its text, turn ID and optional model key per
session. Main rechecks authorization before display. Normal shutdown and cold
startup preserve it; disabling the feature clears it. Ordinary plugin offers
keep their bounded lifetime. No transcript or image is copied into this cache.

### Temporary candidate groups

A plugin may need to generate alternatives asynchronously. Checking only for
an empty draft on arrival misses edits that were erased in the meantime.
Instead, Main issues a single-use target after a main-window availability
check. It binds the plugin, visible session snapshot and latest turn for at
most 60 seconds. The renderer also binds the editor and its edit revision.
Reserve the target before asynchronous reauthorization. Keep one target per
plugin and at most 64; refreshing one must not crowd out other live targets.

Reuse `composer.suggest` and the existing reply channel: availability is
already observable through an ordinary offer, and a probe does not displace
it. Do not expose draft content or create a general editor subscription.
Groups share one slot and one expiration time, not the bundled prediction
cache. Navigation is host-owned; no plugin code runs in the renderer.

## Consequences

The SDK gains additive permissions and APIs without a database migration or
changes to ordinary conversation execution. Prediction stays optional and can
be removed independently of the host composer contract. Temporary targets
remain visibility-bound. [Session-retained suggestions](plugin-retained-composer-suggestions.md)
add opt-in retention and refresh, not partial-input completion. Explicit
[prompt transforms](plugin-composer-transform.md) use a separate grant.

## Alternatives

Copying the complete official-enhancements plugin would include unrelated
features and broader dependencies. Reading arbitrary native histories or
reusing tool-only LLM context would grant more access than prediction needs.

## Validation

Contract tests use actual plugin child processes and a simulated provider.
Renderer tests cover draft acceptance, dismissal, switching, autocomplete and
IME; service tests cover main-window ownership and async project/session races.
