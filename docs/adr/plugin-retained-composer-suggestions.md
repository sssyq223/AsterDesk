# ADR: Retain opt-in composer suggestions in the renderer

- Status: Accepted
- Date: 2026-12-26
- Extends: [Composer suggestion targets](plugin-composer-suggestion.md)

## Context

A temporary target protects the draft by rejecting late replies after a
session switch. That also discards useful alternatives. A plugin cannot tell
whether the user edited and emptied the draft or dismissed a suggestion.
Replaying offers on activation risks restoring unwanted text and repeating
billable work.

## Decision

Keep ordinary targets visibility-bound. Under `composer.suggest`, let a plugin
request a retained, single-use target while the composer is visible and empty.
Main checks authorization, turn identity and the 60-second delivery deadline.
The renderer tracks the project, draft key, edit revision and selected index
for at most 64 sessions in memory. Switching sessions alone preserves the
selection. Inactive delivery is not a visible presentation. Restore only when
the same draft is still eligible.

The shell owns the buttons in the left `composerControl` slot. Plugins request
navigation and refresh as data rather than registering renderer code. No
`renderer.extension` grant, draft access or send authority is added. Main
routes refresh only to the owner. A new probe must name the current request
before a replacement can be generated. See the [API contract](../spec/07-plugins/03-plugin-api.md#session-retained-suggestions).

## Consequences

A failed refresh leaves the group usable. Editing or dismissing it prevents
a late reply from restoring it. Eviction and reload lose groups by design.
They never enter the transcript, database or bundled Tab prediction cache.
Older hosts can still use temporary groups or single suggestions.
