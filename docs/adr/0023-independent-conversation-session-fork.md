# ADR 0023: Independent Conversation Session Fork

## Status

Accepted.

## Context

AsterDesk already preserves linear regenerate variants within one
conversation. Users also need a Codex-style command that copies the current
conversation so later prompts and configuration changes can diverge without
rewriting the source.

Composing `session.create` and message replacement in the renderer would expose
partial children, lose canonical transcript blocks, omit per-session execution
configuration, and cross the Rust host's persistence ownership boundary. Adding
the operation while retaining protocol v4 would also allow an older host to
pass startup handshake and fail only when the new command is invoked.

## Decision

- Protocol v5 adds required host RPC `session.fork` and renderer IPC
  `session/fork`.
- The Rust host owns one snapshot operation: by default it copies the source's
  complete active canonical transcript into a new session and remaps message
  and tool-call identifiers. Optional `throughMessageId` makes the snapshot end
  inclusively at that message; an unknown boundary creates no child and returns
  `NOT_FOUND`.
- The child inherits project, provider, model, mode, thinking, and permission
  mode. It does not inherit turns, regenerate revisions, notifications,
  artifacts, session grants, scratch data, pin state, or live runtime state.
- No parent/child lineage is stored. This is an independent conversation copy,
  not a message tree and not a replacement for linear regenerate history.
- Assistant response Fork uses the bounded snapshot directly. Assistant Edit
  uses the same bounded child, stores original/edited response tails in that
  child's existing linear revision store, and activates the edited tail. The
  source transcript, revisions, runtime, and provider-cache state remain
  untouched.
- Ordinary Fork/Edit remains available only while the source is idle.
  SideAsk is the narrow exception: an explicit message anchor in a completed
  earlier turn can be snapshotted while a later source turn runs. The host
  validates the completed-turn boundary and copies that entire turn, not a
  partially generated assistant fragment. The active turn remains forbidden.
  Electron exposes `AGENT_BUSY` and normalizes the host's persisted unsafe
  boundary `CONFLICT` guard at the IPC boundary.
- SideAsk retains its existing durable source relation and independent child
  execution. A renderer-owned adjacent pane binds all transcript, model,
  thinking, permission and Send/Stop controls to the child session id. Closing
  the pane neither deletes nor stops the child. Parent messages arriving after
  the snapshot are never automatically copied into the child.
- A handled file or index failure removes the child transcript and leaves no
  visible child. Process crashes continue to follow the transcript store's
  existing orphan-file recovery policy.

- Large forks keep complete durable history without returning it all to the
  renderer. The desktop requests the existing bounded history-tail projection;
  omitted paging options retain the legacy full-response RPC contract. Source
  metadata is read separately, and messages plus compactions are read together
  once for the canonical copy. Renderer budgets never delete durable history.
- Fork creation provides immediate pending feedback and is single-flight per
  source session across desktop entry points. Busy or stale message actions
  report a reason rather than returning silently. Completion after another
  navigation still records the child without stealing the active conversation.
## Consequences

- Renderer and host binaries from protocol v4 are rejected during startup
  instead of failing lazily when Create branch is selected.
- Source and child can evolve, reconfigure, persist, and delete independently.
- Fork storage cost is proportional to the active transcript size.
- Message-scoped Fork/Edit storage cost is proportional to the canonical
  prefix through the selected response plus any child-only revision payloads.
- Every child has a new session id and first creates/reseeds its own pi runtime;
  edited context never reuses cache state built from the source transcript.
- The initial implementation intentionally has no ancestry UI, merge operation,
  or arbitrary message-level branch tree; Edit rollback stays a two-entry
  linear revision family.

## Alternatives

- Renderer-owned `create + replaceMessages`: rejected because it is not atomic
  across the host-owned transcript and index.
- Persistent parent/child lineage: deferred because the requested workflow only
  needs an independent copy and D109 keeps message revision navigation linear.
- Copy regenerate revisions: rejected because revision roots and message
  identifiers would require a second branch graph and ambiguous pager history.
