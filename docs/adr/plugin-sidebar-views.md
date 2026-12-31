# ADR: Open plugin views as standalone pages from the sidebar

- Status: Accepted
- Date: 2026-12-31
- Related: [View scope](plugin-view-scope.md), [Transcript selections](plugin-transcript-selection-views.md)

## Context

A project dashboard needs more space than a tab beside a conversation. Opening
it in a detached window would separate it from desktop navigation. Loading
plugin code into the renderer would give it access to the host UI.

## Decision

Add optional `placement` to `contributes.views[]`. Keep `workPanel` as the
default. For `sidebar`, the host draws a navigation entry after the built-ins
and opens the existing isolated native view in the center. The host owns
navigation, bounds and visibility. Do not expose `renderer.extension` or a
plugin command to take over the center area.

Track each destination by `ref`, not its translated label. Selecting the same
entry again goes back. Remove unavailable refs from history and return to chat
if the active page disappears. Hide the work panel without changing its tabs.

Keep the `ui.view` grant, project activation checks and live instance `scope`
independent of placement. Global pages open without a session ID. Show a
prompt if a scoped page lacks the required local context. Reserve transcript
selections and `location` for work panel views.

## Consequences

Existing manifests keep their tabs. A plugin that needs both a tab and a page
must declare distinct view IDs. Both use the same sandbox and plugin storage
partition; a sidebar entry grants no additional access to conversations.
