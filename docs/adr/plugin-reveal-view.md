# ADR: Let plugins reveal their own work panel views

- Status: Accepted
- Date: 2026-12-31
- Related: [View scope](plugin-view-scope.md), [Sidebar pages](plugin-sidebar-views.md)

## Context

A plugin command can produce a result for a docked view after the user has
switched conversations. Opening a tab in the previous conversation hides the
result. Navigating an existing page to show it can discard unsaved edits.

## Decision

Expose `pi.ui.revealView` in the plugin process and `ui.revealView` on the
panel bridge. The host requires `ui.view` and activation in the current
project. It opens or focuses a tab only in the current local session. An
optional `sessionId` guards against a stale request; it never selects a session.

Resolve `viewId` only among the caller's declared `workPanel` views, including
those with no placement. Allow omission only for a single such view. A
`sidebar` page is neither a target nor a reason to require an ID.

Trim `location` and reject values longer than 8192 UTF-16 code units. Reuse
`piViewOpen` on creation and `view:open` on a loaded page. Each explicit
reveal with a nonempty location signals the page, even for the same value.

## Consequences

A live page keeps its state. Plugins can request focus without access to
renderer internals, a new permission or `renderer.extension`. They must
handle rejection if the user leaves the named session.
