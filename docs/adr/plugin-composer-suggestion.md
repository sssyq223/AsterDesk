# ADR: Permission-gated composer suggestions and visible conversation excerpts

- Status: Accepted
- Date: 2026-12-12

## Context

PI upstream provides a plugin composer suggestion channel and an official
next-message predictor. AsterDesk needs the same small reusable host contract,
while prediction policy and model requests remain in an opt-in plugin.
Previously, background plugins could read only their imported sessions; native
LLM context was limited to an active tool invocation.

## Decision

Adapt the single-suggestion channel from PI commit a6f4ba121. Keep presentation,
visibility, turn freshness and acceptance in the host; the plugin owns prompts,
model selection and rate limiting. Tab fills a draft and never sends it.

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
destruction reset visibility and pending offers; new turns and plugin disposal
clear suggestions. Request IDs bind replies to pending offers with timeouts.

Ship `pi.tab-prediction` disabled, with predictions separately off by default.
It reads the bounded excerpt after a successful turn and uses `agent.complete`
at most once per turn and three times per rolling minute. Settings expose the
model, thinking level and prompt; model calls may incur provider charges.

## Consequences

The SDK gains additive permissions and APIs without a database migration or
changes to ordinary conversation execution. Prediction stays optional and can
be removed independently of the host composer contract. This port omits
multi-candidate suggestions, prompt transformation and partial-input completion.

## Alternatives

Copying the complete official-enhancements plugin would include unrelated
features and broader dependencies. Reading arbitrary native histories or
reusing tool-only LLM context would grant more access than prediction needs.

## Validation

Contract tests use actual plugin child processes and a simulated provider.
Renderer tests cover draft acceptance, dismissal, switching, autocomplete and
IME; service tests cover main-window ownership and async project/session races.
