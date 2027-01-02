# ADR: Isolated plugin runs use host-owned ephemeral file leases

## Status

Accepted for the first staged `agent.run` delivery.

## Context

Plugins currently have a tool-free one-shot `agent.complete`. Repeating that
operation cannot preserve native assistant/tool transactions or line-edit
receipts. Reusing an ordinary durable chat would couple background plugin
work to transcript history, Plan/Goal state and session permissions that the
caller has not acquired. The existing process model assigns agent execution
to Node and authoritative native/file permissions to Rust.

## Decision

Keep the frozen process direction. The plugin calls a Main-owned broker with
explicit messages. Main owns bounded admission, status, owner identity and
provider binding; a dedicated one-run Node sidecar executes the model/tool
loop. Its protocol exposes only events, native tool requests, tightly bound
provider authentication and terminal results, not a general Host RPC proxy.

Rust owns short-lived opaque file leases with an immutable captured workspace,
requested native tool names, separate read/write grants, deadline and edit
receipt identity. The dedicated `pluginAgent.*` methods are not reachable
through an ordinary agent sidecar's Host method allowlist. Every file request
passes the native executor under the lease rather than a fabricated session.
Lease revocation stops work without lending authority to other runs.

The staged public API rejects unsupported persistence, contexts, attachments,
MCP/plugin tools and delegation. It creates no database rows and cannot access
an active transcript by implication. Existing `agent.complete`, chat sessions,
experts and context strategies keep their execution paths.

## Alternatives

- A loop over `agent.complete`: simpler, but loses native tool transactions,
  exact message roles and reliable control/cancellation boundaries.
- A hidden ordinary session: reuses infrastructure, but borrows unrelated
  session permissions/state and needs persistence and recovery semantics now.
- Execute the loop in Main: avoids a process, but puts provider streams and
  agent execution into the orchestration process and weakens lifecycle isolation.

## Consequences

Each active run pays for a small dedicated Node process. Strict concurrency,
queue, message and time bounds keep this explicit. Cooperative pause does not
undo already-dispatched file mutations. Stop revokes authority and waits for
owned native work to settle before returning its permit. The process boundary
is not an OS sandbox for trusted runtime code.

A later stage can add durable session saving and reviewed plugin/MCP tools,
but must define new producers, consumers and authorization instead of treating
these leases as a generic session capability. Offline cross-process acceptance
and Rust file-boundary regression tests are mandatory for this boundary.
