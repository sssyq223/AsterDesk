# ADR: Keep plugin project root grants owned by the host load

- Status: Accepted
- Date: 2027-01-02
- Related: [Session-rooted filesystem calls](0266-plugin-fs-root-follows-the-calling-session.md), [Plugin project discovery](plugin-project-list.md)

## Context

A process plugin may need a stable local project directory for its own storage
engine, watchers or transactions. Workspace metadata is not an identity grant,
and the existing `fs.requestDirectory()` has a single shared root whose mutation
would couple independent consumers. Accepting caller paths or session IDs would
turn discovery into arbitrary filesystem authority.

## Decision

Add the process-only `fs.projectRoot` API with host-issued, per-load opaque IDs.
Electron's plugin broker owns native selection, identity validation, active
project admission, lifetime and revocation, using existing trusted Host state.
The SDK defines only the public contract; no registry persistence, renderer
filesystem access or Rust data ownership changes are introduced. Both effective
filesystem grants and both `userSelected` policies are required. Independent
acquisitions do not mutate the ordinary filesystem root.

The [normative contract](../spec/07-plugins/plugin-project-roots.md) owns operation,
error and invalidation semantics. Workspace grants follow workspace generations;
chosen grants do not. Async completion must recheck ownership and authorization.

## Consequences

The API is additive and requires feature detection on older hosts. Existing
filesystem APIs, session-root behavior, permissions and persisted data remain
compatible. Plugins must recheck roots and validate descendants before their
own process-local operations; the API is not an OS sandbox or an atomic
filesystem transaction. Reload deliberately requires reacquisition.

## Alternatives

- Reuse `requestDirectory`: rejected because one mutable root couples consumers.
- Return an unchecked path: rejected because path reuse hides identity changes.
- Let panels select or use raw roots: rejected because this crosses the existing
  process/UI security boundary.
