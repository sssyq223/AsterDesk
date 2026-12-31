# ADR: Read-only context for mobile sessions

- Status: Accepted
- Date: 2026-12-31
- Related: [ADR 0300](0300-lan-browser-remote-preview.md), [ADR 0302](0302-cloudflare-e2ee-relay-mvp.md)

## Context

A phone can already attach over LAN or encrypted Relay. A repository status
scan would include unrelated edits, while forwarding raw tool receipts would
expose native paths and content. A second web server would duplicate trust
and lifecycle management.

## Decision

Use one additive viewer operation on the existing RACP session catalog. The
host runtime projects a bounded history using the same mutation accounting
as desktop and reads HEAD only at the bound project. No path parameter,
new login, persistent index, agent execution or write action is introduced.

## Consequences

The view is a refreshable snapshot, not a live repository monitor. A different
checkout mentioned in chat does not change the branch shown. Long sessions
can show only recent changes, and unavailable data stays distinct from zero.
Older hosts may reject the request; the drawer can retry without re-pairing.
