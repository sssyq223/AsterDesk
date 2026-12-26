# ADR: Scope live plugin views by project or session

- Status: Accepted
- Date: 2026-12-25
- Related: [ADR 0104](0104-plugin-contributed-work-panel-views.md),
  [ADR 0303](0303-work-panel-views-as-webview.md)

## Context

Work panel tabs belong to conversations, but the host has reused one live
page per plugin and view. A filter or unfinished form could follow a user into
an unrelated chat. Always reloading would lose that work on every switch,
even when two chats should share a project dashboard.

## Decision

Let each view opt into a different reuse policy through
`contributes.views[].scope`. Keep `global` as the default. For `project`
or `session`, the host adds the corresponding identity to its in-memory
page key, not to the public view reference. The `ui.view` grant and plugin
activation checks still determine where the view is available.

Electron Main resolves a supplied local session and its project through
host-core's `session.get` with `summaryOnly: true`. Only a project view
opened without a session may use the current workspace. Reject a scoped
open if the required context is unavailable; never substitute a global page.

Keep one four-page LRU cache across all plugin views and scopes. Moving or
deleting a session releases its session pages. Removing a project releases
its project pages and the session pages associated with it.

## Consequences

The host keeps page state separate without passing a project path or session
ID to the plugin or adding either to the page URL. This is not a security
boundary: all instances still share the plugin's storage partition. Separate
partitions would fragment existing logins and require storage migration.
More instances can mean earlier eviction and loss of unsaved in-memory state.
The built-in `pi.browser` tab model and detached `ui.panel` windows are unchanged.
