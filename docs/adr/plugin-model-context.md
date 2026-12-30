# ADR: Process-only per-turn plugin model context

- Status: Accepted

## Context

Plugins can observe turn identifiers but cannot contribute bounded, low-trust
context to a managed model request. Granting transcript access or changing the
system prompt would expand access beyond that need. Upstream supports both
per-turn and persisted session windows; this change implements only the former.

## Decision

Use an independent, explicit high-risk `agent.modelContext` grant together with
`contributes.modelContext: true`. Only isolated plugin processes may export
`onModelContext`. Existing grants and install/update fallbacks never grant it.
The hook receives session/turn identifiers and an optional model key, not the
transcript, draft, system prompt or project path. Project IDs are reserved and
omitted until an authoritative mapping exists.

Electron Main captures at most eight eligible processes in stable plugin-ID
order at the first model request in a managed local desktop turn. Hooks run
concurrently, each with a 250 ms deadline and 4,096 UTF-8 byte limit. Empty,
malformed, failed, aborted and late answers freeze no contribution for that
plugin. Never log returned text or exception details. Main owns turn snapshots;
the session-bound sidecar reverse RPC cannot request another session's context.

Every real model request, including retries and tool continuations, revalidates
the captured process, permission and activation generation. Losing any of them
permanently removes that contribution for the turn. New or restarted plugins
cannot fill an already captured window. The original identifiers and accepted
text remain frozen even if the selected model changes.

The agent runtime adds marked untrusted text with plugin identity to a model-only
copy of the current turn's latest user message. System instructions, durable
history, the renderer and subagents are unchanged. Standalone completions,
native Pi sessions, assistant coordination and compaction summaries do not use
this hook. Missing context must not fail or delay the primary model request
beyond its bounded read window.

## Consequences

Old plugins remain unchanged; obtaining this ability needs new consent. The
feature neither reads private content nor grants any existing session access.
The turn-end and session-release lifecycle aborts pending work; process disposal
invalidates captured providers. Context lives in main memory only. Frozen
cross-turn session context, session read policies and expert routing remain
separate future work.
