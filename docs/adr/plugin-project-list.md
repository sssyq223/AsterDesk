# ADR: Scope plugin project discovery to explicitly approved roots

- Status: Accepted
- Date: 2026-12-26
- Related: [Project IDs](0201-plugin-project-ids-and-session-refresh.md), [Workspace roots](0263-project-folder-roots-for-plugin-views.md)

## Context

Project pickers need stable identifiers without opening workspaces. Unlike the
visible workspace, a durable catalog can disclose the names and absolute paths
of unrelated projects. Permissionless enumeration as implemented upstream, or
reusing the ability to create a project, would expose new information to old
plugins. A group can also contain roots outside a plugin's scope.

## Decision

Use a separate high-risk `projects.read` grant. Main projects the two existing
Host queries into the [public API](../spec/07-plugins/03-plugin-api.md#project-discovery).
Both plugin processes and panels use the same caller-bound broker. Filter the
primary path and every additional root separately. Missing scope fails closed.
Keep the plugin registry readable as a flat list and record explicit approval
so a previously unknown permission string alone cannot authorize enumeration.

## Consequences

Plugins targeting both hosts need to declare this permission on AsterDesk and
handle denial. An older host can omit the API; a downgrade and registry rewrite
that discards approval may require fresh consent. A project path is display
metadata, not a file capability. The two reads do not create a transactional
snapshot; missing group metadata degrades to the primary folder only.
