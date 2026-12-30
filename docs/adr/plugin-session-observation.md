# ADR: Process-only session observations

- Status: Accepted

## Context

Background plugins need to distinguish a new user input from automated work, retries
and historical edits. Polling the transcript requires broader access and can miss
short turns. The existing turn-end event is also sent to panels and cannot be
silently redefined without breaking existing clients.

## Decision

Reuse the plugin process event stream with a separate medium-risk grant and a
live session-to-project check at delivery. Drop unknown bindings; never fall back
to the foreground project. Allow only identifiers, not text, model data or paths.
An app capability probe reflects the effective observation grant, not approval
for any specific session. Network capability discovery conveys no network grant.

Only Rust knows whether an append actually inserted a user row. Add an optional
canonical ID to its successful receipt rather than inferring insertion from a
pre-read. Classify automation by request identity at the control gateway; never
persist origin markers or trust a caller-supplied flag.

## Consequences

Events are hints, not an archive or delivery guarantee. Older binaries, a
restarting process or a missing scope may produce no notification. Consumers
must retain recovery paths. There is no database migration, implicit grant,
panel bridge change or replacement of the existing turn-end flow.
