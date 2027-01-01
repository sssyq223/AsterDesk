# ADR: Add optional plugin context strategies without replacing native compaction

- Status: Accepted
- Date: 2027-01-01
- Related: ADR 0301, ADR 0049, ADR 0214

## Context

AsterDesk already has rolling summaries, a provider-valid recent window,
background preparation, durable checkpoint installation, and model-dependent
compaction policies. Adding the upstream `contextStrategies` extension surface
must not replace that behavior or migrate existing sessions to a new policy.
`onModelContext` only appends untrusted reference text and is not a history
projection API.

## Decision

1. Add an optional global strategy selection, carried through the existing
   session launch and trusted extension pipeline. The default means the current
   AsterDesk compaction behavior, not a newly imported upstream policy.
2. Strategies are declared by a plugin and registered by its trusted agent
   extension. Existing `agent.extension` trust, enablement, and project scope
   remain the admission boundary. No second plugin registry is introduced.
3. A strategy proposes omission or summarization of host-owned context entries.
   It cannot rewrite system instructions, the current task, or fragments of a
   tool transaction. Ordinary projections affect only the provider request and
   never rewrite the durable transcript.
4. Rust Host Core owns strategy state, revision checks, bounded history access,
   and in-memory runtime/operation leases. Admission captures the current
   selection; each data call rechecks live grant, scope, declaration, and lease.
   The runtime owns plan validation/materialization and the final provider
   budget gate. No renderer database access or runtime persistence is added.
5. Invalid, unavailable, timed-out, or failed strategies fall back to the
   original native context/compaction path with a bounded diagnostic. The
   fallback starts from unmodified history. Abort, Stop, and disposal are
   terminal and never trigger fallback dispatch. Host-acknowledged cancellation
   fences delayed writes; it does not roll back cache writes accepted before
   the Host processed the fence. Cache state is disposable, never a checkpoint.
6. The default preserves native automatic/background compaction. An opted-in
   plugin owns ordinary projection and uses the native chain on safe fallback.
   Explicit manual compaction always remains native. A temporary plugin
   projection cannot silently replace a durable checkpoint.

## Upstream difference

The upstream global-context-strategies design also changes native compaction
selection and makes strategy errors fail closed. Those changes are deliberately
not imported. AsterDesk retains its existing native hard-budget gate: fallback
is not permission to send an oversized request. If native compaction cannot
produce a valid request, the request still fails as before.

## Consequences

- Existing settings and sessions keep their default behavior without migration.
- Users opt into plugin projection, and can return to the default explicitly.
- Trusted extension code has sidecar privileges, not a new OS sandbox.
- State remains scoped to its plugin, strategy, and session. Stale or revoked
  operations cannot commit, and disposal closes the Host-recognized lease.
- A projected request may be smaller than the visible transcript. Durable
  checkpoint presentation remains governed by the existing compaction policy.

## Alternatives

Copying the entire upstream coordinator was rejected because it would change
native defaults and failure recovery. Implementing this as `onModelContext`
was rejected because appended reference text cannot safely remove history or
preserve complete transactions by construction.
