# ADR: Independent grants for plugin session history and edits

- Status: Accepted
- Date: 2026-12-26
- Amends: [ADR 0200](0200-plugin-owned-session-api.md) and [ADR 0201](0201-plugin-project-ids-and-session-refresh.md)

## Context

History tools need access to desktop conversations and other plugins' imports.
The upstream project's decision record 0340 uses `session.read.all` for this.
AsterDesk already issued that grant for [visible excerpts](plugin-composer-suggestion.md); reusing it
would expose entire histories without fresh consent.

## Decision

Stage 7 adds three independent high-risk grants: `session.read.history`,
`session.update.all` and `session.delete.all`. Each requires explicit consent
and global activation. The Electron broker alone chooses scope per operation.
Host-core excludes private, assistant and native CLI sessions. Existing `.own`
and visible reads keep their limits. See the [API](../spec/07-plugins/03-plugin-api.md#session-history-and-edits)
and [matrix](../spec/07-plugins/13-plugin-permissions-matrix.md).

Local package and folder installs review these grants before replacing any
files. The broker binds approval to the manifest identity and permissions,
and to the archive digest when present. Development registration persists
the same approval used to load the child; startup and bundled synchronization
must not synthesize new history grants from a declaration.

Unlike upstream, even append must wait for active and settling turns. Transcript
edits and whole-session deletion must also wait for persistence to settle.

## Consequences

A plugin can replace an entire transcript without a read or delete grant, so
update consent must describe replacement explicitly. The existing `sessionsChanged`
event can identify the affected session for refresh. No plugin script runs in
the renderer and no plugin gains direct storage access.
