# 20. Plugin Context Strategies

## Purpose and compatibility

`contributes.contextStrategies` lets a trusted agent extension propose a
model-facing history projection. It is separate from `onModelContext`, which
only appends bounded, untrusted reference text.

The global `AppSettings.contextStrategy` is optional. Missing selection or the
built-in default preserves the existing automatic, background, manual, and
model-dependent compaction behavior. Plugin projection is opt-in and is not a
new native compaction policy. An unavailable saved selection is preserved for
the user but executes through the native fallback path.
Selection is captured when a runtime is acquired; changing Settings does not
reconfigure an executing turn. A selected plugin owns ordinary request
projection; native automatic/background compaction is used by the default
path or safe fallback. Explicit manual compaction always remains native.

## Declaration and registration

A strategy declaration has `id`, `name`, optional `description`, and
`apiVersion: 1`. It belongs to the declaring plugin and requires a valid
`contributes.agentExtensions` entry plus the existing `agent.extension` grant.
The registration is made in that extension with `registerContextStrategy`;
registration alone cannot create an undeclared selectable strategy. Settings
lists eligible plugin contributions using the plugin-qualified identity.

Trusted extensions execute with the Agent sidecar's privileges. The plugin
process sandbox does not apply to them, and strategy registration grants no
new filesystem, network, provider-credential, or cross-session access.

## Projection contract

The SDK exports `ContextEntry`, `ContextOperation`, `ContextPlan`,
`ContextStrategyContribution`, `ContextStrategyRequest`, `ContextStrategyContext`,
`ContextStrategyScope`, and `ContextStrategy`.

- Entries have runtime-assigned IDs, a `kind` of `user`, `assistant`,
  `transaction`, or `protected`, a `removable` flag, and bounded text.
- A plan has `operations`. An `omit` operation names entry IDs; a `summarize`
  operation names entry IDs and supplies replacement text. Unknown, duplicate,
  protected, out-of-bound, or malformed references are rejected.
- System instructions and the current task are protected. Tool calls and their
  matching results form indivisible transactions. Plugins cannot manufacture
  provider roles, tool identities, or system messages through summary text.
- The SDK reason union is `request`, `requested`, or `manual`. This runtime
  invokes plugins for `request` and model-requested `requested` only; `manual`
  is reserved for API compatibility and does not route `/compact` to a plugin.
  Requests include a budget (`tokens`, `hardLimit`, `compactAt`).
- The runtime materializes accepted plans, then enforces the final model
  budget. A plan cannot bypass the existing request guard.

A successful ordinary projection is request-local. It does not delete, replace,
or append to the transcript and does not become a durable compaction checkpoint.
Selecting the default later restores the native view of the same history.

## State, history, and lifecycle

The strategy context exposes cancellation, bounded `history.read`, token
estimation, and asynchronous `state.get`/`state.set`. Rust Host Core owns all
persisted state and history access. Access is scoped to plugin, strategy, and
session; live ownership, declaration, scope, permission, and revision checks
remain mandatory on writes and validation. Stale results are rejected instead
of overwriting a newer projection's state.

Host admission captures the selection in an in-memory runtime lease; each
projection uses a separate operation ID. Every data call checks the lease,
operation, live declaration, grant, and scope. Validation and writes also check
the history hash and cache revision.
Cancellation invalidates the operation and disposal closes the lease; after
Host acknowledges either fence, delayed writes cannot commit. A disposable
cache write already accepted before Host processes cancellation may remain;
cancellation does not roll back an acknowledged write or alter a checkpoint.
Leases are not persisted, and must be reacquired after a Host restart.
The embedding proxy orders sidecar sources; runtime lease and operation
generations are monotonic. Constant-space high-water marks reject replay
without exhausting a per-request or per-acquisition tombstone quota.
Host bounds fence tracking to 1,024 distinct sessions per process. New sessions
fall back safely when that bound is reached; existing tracked sessions continue.

Historical file scanning, hashing, and page decoding must not hold the global
Host state lock. Scan work is bounded; finishing it rechecks live authorization,
lease/operation fences, history consistency, and cache revision before returning
data or committing state. A history mutation during scanning rejects stale work,
including same-length rewrites; file size alone is not a history revision.

`activate` owns the strategy's scoped prompt, tools, and event handlers. The
scope has a lifetime signal; retirement/disposal removes its effects and calls
`deactivate`. Reload or selection changes cannot leave late handlers or state
commits active for a retired owner.

On ordinary strategy errors, timeout, invalid output, unavailable selection,
or rejected state/plan validation, the runtime reports a bounded diagnostic
without plugin exception contents and uses untouched native history and the
existing compaction chain. Stop/abort/dispose instead terminates the operation:
no fallback provider request; delayed results are fenced from new state writes.
Native hard-budget and checkpoint failures retain their existing blocking behavior.

## Acceptance

Use isolated temporary plugins, profiles, and offline provider fixtures:

1. Leave the setting absent or select the default; compare provider history and
   automatic/manual/background compaction with the existing baseline.
2. Declare and register a strategy, select it in Settings, and send consecutive
   requests. Confirm omitted history is absent only from the provider context,
   the current task survives, and transcript/history remains readable.
3. Exercise summaries, complete tool transactions, protected/unknown/duplicate
   IDs, oversized plans, state revisions, and session/plugin isolation.
4. Disable/unload/revoke the owner, switch selection, throw, timeout, or abort
   during asynchronous work. Check safe native fallback for ordinary failure,
   and no dispatch/late commit after cancellation or retirement.
5. Reopen the session and upgrade a nonempty database. Keep existing checkpoints
   and settings intact; strategy state remains Host-owned.
6. Gate a large-history scan, complete an unrelated Host request and cancellation
   while it is paused, then resume. Reject stale work after history mutation,
   revocation, lease replacement, or session deletion without a late cache write.

See [the decision record](../../adr/plugin-context-strategies.md),
[trusted extensions](16-trusted-extensions.md), and
[the E2E plan](../06-delivery/04-e2e-test-plan.md).
