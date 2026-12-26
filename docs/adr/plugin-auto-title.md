# ADR: Authorize bounded first-turn titles separately from session editing

- Status: Accepted
- Date: 2026-12-26
- Related: [Session history](plugin-session-history.md), [Plugin API](../spec/07-plugins/03-plugin-api.md#automatic-session-titles)

## Context

Generating a session name needs a small excerpt, not permission to read and
rewrite conversations. Matching placeholder text cannot distinguish a human
choice from the same text supplied by Desktop. Sidebar preferences do not
cover other writers or provide concurrency control.

## Decision

Require a separately reviewed high-risk `session.autoTitle` grant in the plugin
process. Main checks the activation scope against the persisted project, fences
pending reads and coordinates access with idle sessions and pending saves.
Host-core rechecks the project binding and projects only first-turn text from
the message index. A live authorized plugin replaces the built-in automatic
model request in its scope. Explicit requests are not intercepted.

Store title provenance and message eligibility in schema v34. Use distinct
manual, fallback and generated writes, with an exact title comparison and a
default-source check in the same transaction for automatic changes. The first
generated write wins; a later manual rename always takes precedence. Do not
translate conditional writes into unconditional remote renames.

## Consequences

Upgrades preserve old titles instead of guessing intent or rescanning files.
Older builds that reject v34 need the pre-upgrade backup. Plugins must tolerate
null context, stale writes and a missed turn event. A plugin that declines to
name a session leaves its first-prompt fallback intact. Model completion needs
its own grant. Neither the panel bridge nor existing history grants gain access.
