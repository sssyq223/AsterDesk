# ADR: Host-rendered plugin controls

- Status: Accepted

## Context

Plugins can register commands but users have to leave the immediate chat
surface to find them. Loading third-party modules into the chat document
would expand trust beyond the isolated plugin process (ADR 0008).

## Decision

Adopt the data-only subset of upstream UI slots. The host validates manifest
data and owns rendering, localization and interaction. Route clicks through
the command channel with an explicit plugin and slot identity. Recheck the
live registration and project scope in Main rather than trusting a rendered
snapshot. Keep normal palette calls unchanged.

## Consequences

This is additive: no new permission, database migration or renderer module.
Plugins retain command discovery without slots. A control does not receive
message contents or identifiers, even beside a particular message. Richer
interactions or access to host state require separate decisions.
