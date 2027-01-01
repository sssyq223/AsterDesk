# Plugin project root grants

`pi.fs.projectRoot` is an additive **plugin-process-only** API. Feature-detect it
on older hosts. Panels cannot invoke it, including through the panel bridge.
The SDK contract is:

```ts
pi.fs.projectRoot(input:
  | { kind: "workspace" }
  | { kind: "choose" }
  | { kind: "check"; id: string }
  | { kind: "release"; id: string }
): Promise<{ id: string; path: string } | null>
```

## Admission and ownership

Every operation requires a loaded plugin active in the current project, effective
`fs.read` **and** `fs.write` grants, and `root: "userSelected"` on **both**
manifest filesystem modes. One permission or one matching root is insufficient.
Global activation does not bypass active-project scope. Main derives the plugin
load, selected session, calling tool session and workspace from trusted host
state; no operation accepts a caller path, session ID, plugin ID or extra field.
`workspace`/`choose` reject an `id`; `check`/`release` require an ID matching
`^[A-Za-z0-9_-]{1,128}$`. IDs are opaque: callers must retain the returned value.
Malformed arguments and denied permissions reject rather than returning `null`.

Each acquisition issues a distinct opaque random UUID, even for the same path.
There may be at most 256 live grants per plugin load; exceeding the cap rejects.
A grant belongs to that load alone, not another plugin or its next load.

## Operations

- **workspace**: Return the current eligible local workspace, never session
  scratch, plugin data or a newly created directory. A selected session must
  agree with the visible workspace; a calling tool must also belong to it.
  Missing, remote or ineligible workspace roots reject with `NOT_FOUND`.
  Plugins create their own dedicated subdirectory beneath an acquired root.
- **choose**: Use the host-owned native directory picker to acquire one eligible
  local directory; cancellation returns `null`. This is independent of
  `fs.requestDirectory()` and its shared `userRoot`: neither operation changes
  the other's root or grants. A selection is not a caller-supplied path.
- **check**: Return the original `{ id, path }` only while the grant is owned by
  this load and still valid. Unknown, foreign, released, missing, unavailable,
  replaced or stale roots return `null`, not another directory or a new grant.
  A failed identity check invalidates the grant; it cannot revive if the path is
  restored later. Authorization failures still reject.
- **release**: Revoke only the caller's matching ID and return `null`. Repeated,
  unknown or foreign IDs are harmless and return `null`; other grants survive.
  Argument, permission and active-project checks still apply.

## Identity and lifecycle

Main validates canonical path, directory type, device, inode and birth time at
acquisition and check. Symbolic links, junctions, redirected ancestors and
protected roots are denied; a lexical path or matching name alone is not an
identity proof. Checks fail closed when identity is unavailable.

Every workspace switch invalidates workspace grants, including A → B → A.
Chosen grants do not depend on workspace identity and survive workspace switches,
provided the caller remains authorized and active in the current project.

After awaited work, including a picker or filesystem inspection, Main rechecks
load ownership, effective grants and the applicable scope/workspace generation
before returning a path or admitting a grant. Release, revocation, scope changes,
unload and reload cannot let a late result recreate a revoked grant. Old grants
die on unload, disable, crash, runtime replacement or restart. Nothing is
persisted; there is no database, manifest, profile or settings migration.

## Boundary and plugin obligations

Project-root grants **do not expand ordinary `pi.fs` path scopes**. These IDs are
not dropped-file `grantId` values, and are not accepted by `readText`, `stat`,
`readRange`, `writeText`, `list` or other ordinary filesystem operations as root
selectors. Their existing scope, deny-list and consent rules remain unchanged.

This is not an OS sandbox or a promise of atomic protection against filesystem
replacement. A plugin using process-local filesystem access must keep absolute
paths in its process, validate each descendant and containment, recheck before
use or commit, and dispose of watches and transactions on invalidation. It must
not forward the root or raw filesystem authority to a panel.

See the [security decision](../../adr/plugin-project-roots.md),
[permission matrix](13-plugin-permissions-matrix.md) and
[acceptance scenario](../06-delivery/e2e/plugin-project-roots.md).
