# ADR: Session-scoped plugin context cards

- Status: Accepted

## Context

Static slots cannot present changing session-specific rows. Running plugin
code in the conversation would expose more than the rows need (ADR 0008).

## Decision

Use the existing plugin process, with a separate `ui.contextCards` grant.
The shell publishes its local selection; Main binds it to the current frame,
checks session and workspace scope and requests strict, bounded data. Only
Main resolves action names from the last accepted snapshot. The renderer
owns presentation and sends identities, never an action to execute.

## Consequences

The plugin learns the selected local session ID, not its transcript. Reads
can be superseded and a click may require a fresh snapshot after reload or
scope changes. No database migration, new process or permission for existing
plugins is needed. This does not add trusted renderer extensions.
