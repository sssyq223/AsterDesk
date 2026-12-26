# ADR: Docked views can accept transcript selections

- Status: Accepted
- Date: 2026-12-25
- Related: [ADR 0104](0104-plugin-contributed-work-panel-views.md),
  [ADR 0268](0268-remove-quotes-annotations-and-side-chats.md),
  [View scope](plugin-view-scope.md)

## Context

A user may want to send a passage to a notes view without giving the plugin
access to the conversation. The user should choose both the text and its
recipient, without restoring the retired quote or side-chat actions.

## Decision

A docked view can opt in with `contributes.views[].acceptsTranscriptSelection`.
The host renders its localized title and icon in the message context menu for
a nonblank selection under 64 KiB in UTF-8 in the current local desktop chat.
Only choosing the view opens it and sends a one-way `view:selection` event
with `{ sessionId, text }` to that instance. The existing `ui.view` grant,
project activation and live page scope rules still apply.

While the page loads, keep only the latest selection in memory. Discard it
on a switch away. Recheck the session, permission and activation after load
before delivering it once, even if the page is shared across chats.

## Consequences

Existing views stay out of the menu by default. The plugin gains no selection
reader, transcript access or permission to write to the session or composer.
The host does not persist or replay the selection. A view can miss an event
if it registers its listener too late.

## Alternatives

Using the view's location would put private text in a URL and replay it on
reload. A host-rendered menu item avoids granting `renderer.extension` just
to let a user choose a destination.
