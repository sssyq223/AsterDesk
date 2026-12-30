# ADR: Read-only exec orchestration

- Status: Accepted
- Date: 2026-12-06
- Related: [ADR 0048](0048-lazy-per-turn-tool-activation.md)

## Context

Provider-native parallel calls only run concurrently when the model emits
several calls in one assistant response. Observed models sometimes submit
independent searches in separate rounds despite batching guidance. Client
scheduling cannot make calls in different model rounds overlap.

## Decision

Add an always-active root Agent `exec` tool with one JavaScript `code` field.
Use the independently versioned `pi-codemode` QuickJS/WASM sandbox without
upgrading pi-ai or pi-agent-core. A fresh worker hosts every invocation.
No host process globals or arbitrary module imports enter the VM.

The injected capability table contains only currently eligible native Read,
ReadContext, Glob and Grep definitions. Dispatch reuses those definitions,
argument validation, extension hooks and Host permissions; it does not create
a second filesystem execution path. Session eligibility is rechecked after
awaited hooks. The surface excludes commands, writes, plugins, nested exec,
private experts, assistant coordination, and Plan/Goal negotiation.

Keep orchestration, nested dispatch, resource limits and session wiring in
separate runtime modules. The pinned upstream worker bridge gets an adapter
that bounds output and call payloads before the sidecar receives them; VM
heap limits alone cannot bound output accumulated on the host thread.
Tests exercise this adapter in development and in a standalone bundle.

Cancel unfinished calls at script settlement, timeout, Stop or disposal and
wait for native cleanup and worker exit. Count workers until exit. Preserve
per-read outcomes and timings in existing tool-result details; caught errors
also appear in the text summary. Existing persistence formats remain unchanged.

Expose root Agent reads/searches only through exec, including single reads;
ToolSearch cannot reactivate their direct schemas. Ordinary Agent delegates
also receive the sandbox when their resolved grants include native reads.
They retain direct reads for compatibility. Reusing root approval leases
would conflate independent permission scopes. Instead each nested operation
uses its child-owned native tool and normal per-read Host checks. This can
require separate approvals but never widens the grant. Plan/Goal tool
surfaces remain unchanged. Host-owned, ephemeral tools.exec.begin/end leases
bind nested tools.execute calls to the session and invocation using an optional
execScope field. Project reads stay automatic; one external-path approval covers
all reads in that script, including concurrent calls. Denial is shared too.
End, cancellation and Host shutdown revoke the scope; a 120-second expiry bounds
orphaned leases. A legacy Allow session response remains invocation-only, and
current approval views hide that action for exec. Full access skips approvals
across invocations. Native path/ignore checks remain authoritative.

## Consequences

Every model/API receives the same surface and batching guidance. Native reads
remain implementation details for root Agents. Real model willingness to select exec still requires
user testing; fixture responses prove client behavior only.

The release bundle now contains a separate worker and QuickJS WASM resource.
Changing the pinned dependency requires rechecking the bridge adapter,
resource limits, cleanup and offline standalone packaging tests.

## Alternatives

- Keep native batching alone: cannot eliminate separate model rounds. Exposing
  both read entry points leaves models choosing between conflicting paths.
- Rewrite provider responses or specialize by model family: rejected because
  it cannot establish independent operations safely and duplicates policy.
- Evaluate JavaScript in Node: rejected because it would expose host
  capabilities or require a separate security boundary implementation.
