# ADR: Versioned session expert bindings

- Status: Accepted

## Context

A mutable plugin package must not silently change a conversation's identity.

## Decision

Keep existing AsterDesk modes, plans and history. Bind a plugin ID, expert ID
and explicit version only while creating a local session. Resolve against the
live registry and validated package; never treat a stored identity as current
permission. If an old version disappears, report the upgrade candidate without
mutating history. Version labels identify declarations, not immutable code.

The host stores bounded JSON and logical file payloads alongside the binding
in SQLite rather than giving plugins session directories. This costs database
space but permits atomic fork copies, rollback and cascade cleanup without a
second filesystem lifecycle. Fork inherits current state, not point-in-time
state reconstructed from messages. Execution and the state bridge must
recheck activation, grants and version before deriving the trusted scope.
Neither the plugin host nor renderer receives a generic state capability.

## Desktop activation

A catalog result can go stale between selection, creation and a later turn.
Use the existing host binding rather than treating picker metadata or cached
runtime state as authority. Rust validates the version and package again;
Main keeps executable paths private and supplies a turn-scoped capability
plus approved declarations and instructions to the primary. Rebuilding a
runtime when prompt content changes costs a cache hit but avoids stale local
development edits. Declarative versions requiring extra capabilities remain
unselectable rather than silently running with partial semantics.

## Process ownership

A shared plugin process would couple hangs, module globals and crashes to
resident services. Workers separate JavaScript state but share process fate.
Use a lazy Electron utility process per executable session instead, accepting
higher concurrent memory use for independent termination. Reuse it only for
the same authorized binding and host, retiring after five idle minutes.
This is fault isolation, not a security sandbox. Preserve the resident plugin
API and keep all authorization and durable state in the host.

Coalesce automatic edits once, in the child. Rust commits each batch before
acknowledgement so a second host cache cannot extend the loss window.
Explicit writes and flushes provide durability points. No restart can recover
unsaved edits, arbitrary globals or handles.

## Invocation-owned private resources

A resource lease is not a JavaScript process. Requiring an entry for Skills or
MCP would run unrelated code, while a shared registry would leak capabilities
across sessions and delegates. Main therefore owns private clients per live
invocation, independently of the reusable JS process. The primary receives
only summaries, schemas and an opaque capability; Rust remains the authority
for project, activation, grants, exact version, mode and live-turn checks.

Reuse the existing confined MCP client and settings/network validation without
a new permission or global registration. Approval remains host-owned at medium
risk. Freeze discovery for the lease and fail on disconnect rather than silently
reconnecting to changed schemas. This trades reconnect convenience and shared
transports for auditable session ownership, deterministic cleanup and rejection
of late or revoked results. Secrets remain in Main/trusted children. Plan/Goal
and ordinary non-primary contexts never acquire these resources. Explicit local
roles are admitted through the capability projection below; unsupported base
modes still reject atomically.

## Gate delivery before publication

Run declared delivery checks inside the existing per-session expert process.
Buffer checked assistant frames in the primary runtime instead of trying to
retract visible text after persistence. This sacrifices incremental text for
checked sessions, but preserves the existing transcript and tool boundaries.
Keep unresolved feedback in the run, not the static prompt or a user message.

Main binds the check and reply to a live invocation and candidate. Rust owns
an outstanding card, not a durable authorization or resumable plugin stack.
This lets renderer reloads recover an interaction while a host restart cannot
replay approval. Deliberately keep this separate from permission prompts and
Plan/Goal approval: a business decision must not expand a capability.

## Reuse the gate at Plan and Goal commit boundaries

A final reply is not the mutation boundary for Plan/Goal: proposals and goal
completion are persisted by tools before that reply. Run `planDraft` before
`SubmitPlan` / `SubmitGoal`, and `goalStage` before `CompleteGoal`. Reuse the
same check engine, private feedback, cancellation fence and durable confirmation
cards rather than introducing a second review protocol. Keep ordinary sessions
and delegates unchanged.

Give these modes a checks-only lease, not the Agent resource projection. Rust
revalidates the manifest, binding and live turn; Main retains the opaque lease;
private tool/MCP/Skill/role grants remain Agent-only. An accepted check permits
only the original tool path to continue: proposal artifacts, user approval,
exclusive task ownership and durable goal audits remain authoritative.

Include the commit surface and all pending inputs in candidate identity.
Canonicalize criterion order, but bind every criterion and evidence value.
Retain the old delivery digest for compatibility. This prevents successful
checks or confirmation replies being reused for a different mutation.

## Role-scoped capabilities on the existing scheduler

Use the existing Task scheduler rather than a second delegation engine. Rust
resolves the validated role grants; Main holds the full declaration and derives
per-role opaque capabilities and filtered catalogs. The runtime selects a trusted
role definition and closes over its capability, never a model-supplied role name.
Both Main and Rust check access. This keeps process and persistence ownership
unchanged and does not change resident plugin permissions or public SDK shapes.

Keeping a local role alive after the parent invocation would require a separate
host-owned authorization lifecycle and durable recovery semantics. This batch
instead cancels these actors at parent completion/Stop and forbids resume and
private compaction checkpoints. That intentionally differs from ordinary
background delegates, whose existing scheduler lifecycle stays intact. Local
roles must finish through TaskWait before the parent ends. A future independent
lifetime must be designed explicitly, not obtained by reusing an expired grant.
