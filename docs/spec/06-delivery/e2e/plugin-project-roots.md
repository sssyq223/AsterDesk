# E2E-PLUGIN-project-roots: Independent load-owned project directories

- **Preconditions**: Use temporary local workspaces A/B, a chosen directory C,
  isolated plugin fixtures, the real plugin runtime and a real utility-process
  fixture. Stub only external Host state and native picker edges; use controlled
  promises for races. Do not use a real GUI, provider, user profile or production
  directory. Keep ordinary `requestDirectory` selection D separate from C.
- **Steps**:
  1. Load an in-scope plugin with effective `fs.read`/`fs.write` and both
     `userSelected` policies. Through its public process API, acquire workspace A
     twice and choose C twice. Check all results, use a dedicated temporary child
     directory, release one ID twice and check the others again.
  2. Cancel a choice; call `requestDirectory` for D; verify project-root choices
     do not mutate D and selecting D does not invalidate C. Exercise an ordinary
     scoped read/write and reject using project-root IDs as dropped-file grants
     or root selectors. Acquire up to 256 live IDs, reject the next acquisition,
     release one and acquire again without invalidating survivors.
  3. Switch A → B → A: old workspace IDs stay invalid, chosen IDs remain valid
     for an authorized in-scope caller. Remove/replace a root and separately alter
     its canonical identity, type, device/inode/birth time; reject links,
     junctions, redirected ancestors and protected roots. Use controlled identity
     fixtures for platform-specific mutations; cover real filesystem replacement
     where supported. An invalidated ID never revives after restoring its path.
  4. Check/release unknown and foreign IDs, unload/reload the owner, and attempt
     reuse from another plugin and the new load. Exercise disable/crash/runtime
     replacement cleanup. Omit each permission and each `userSelected` policy in
     turn; test out-of-scope activation, selected-session/workspace disagreement,
     mismatched calling-tool session, missing and remote workspaces. Send invalid
     kinds, missing/empty IDs, IDs on acquisition, and caller path/session/plugin
     IDs or extra fields. Attempt the reserved API through the panel bridge.
  5. Pause picker/identity inspection; release, revoke permission, change project
     scope, switch A → B → A, or unload/reload before resuming. Verify stale
     completion neither discloses a path nor inserts/recreates a grant. Close all
     process fixtures and temporary resources deterministically.
- **Expected**: Each acquisition has a distinct opaque UUID; a valid check returns
  the original pair only. Missing/stale/unknown/foreign checks, idempotent release
  and picker cancellation return `null`. Invalid arguments and permission/scope
  failures reject. Unavailable workspace acquisition rejects with `NOT_FOUND`.
  Ownership, identity, cap and generations hold across the real process boundary;
  ordinary filesystem scopes and picker roots remain unchanged. Nothing persists.
- **Related specs**: [Project roots](../../07-plugins/plugin-project-roots.md),
  [Plugin security](../../07-plugins/04-plugin-security.md),
  [Permissions](../../07-plugins/13-plugin-permissions-matrix.md).
- **Acceptance**: G (additive plugin API), Security (host-owned identity and
  revocation), Quality (lifecycle, cancellation and compatibility).
- **Milestone**: Plugin maintenance, post-MVP.
- **Status**: Required contract and runtime/utility-process acceptance scenario.
  Documentation is not evidence that automation or GUI E2E has passed.

## Automated entry points

Run from the request worktree root:

```sh
node --test apps/desktop/test/plugin-project-roots.test.mjs
node scripts/e2e-plugin-project-roots.mjs
```

The Node suite covers runtime admission, identity mutations, bounded ownership,
live visible-session selection, filesystem/picker cancellation and lifecycle races
with controlled promises. The Electron fixture covers the public plugin tool API,
real utility-process messaging, dedicated process-local storage, legacy filesystem
compatibility, workspace switching, identity replacement, release, reload and
revocation. It uses a temporary profile and picker fixture, not the live Desktop.
Neither command is a substitute for validation of the final integration commit.
