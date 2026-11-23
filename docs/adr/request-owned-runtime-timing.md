# ADR: Request-owned runtime timing and activity

- Status: Accepted
- Scope: Renderer presentation only
- Implements: `docs/spec/04-ux/09-interaction-patterns.md`, request clock invariant

## Context

A new ordinary or queued-start user request can arrive while an older runtime
turn is still active. The runtime ID alone cannot establish which request owns
its elapsed time or activity phase. The renderer needs request-specific timing
without changing durable messages or clearing the running lane.

## Decision

A runtime turn ID is not proof that the newest ordinary user row owns that
turn. When another retained request already owns the ID, a new ordinary or
queued-start request gets its own pending send clock. The runtime phase uses
the same ownership decision: retry, waiting-model, compaction and planning
must not be moved under the unacknowledged prompt. Keep the running lane and
scroll lifecycle mounted; do not clear session runtime or durable messages.

Steering is selected through the original non-steering request. Same-request
status updates/reconnects retain their clock. An optimistic row replaced in
the live window can keep its clock across ID and timestamp hydration; two
retained rows are not replacement evidence, even at identical timestamps.
A new runtime ID observed over an old request after its terminal boundary is
a provisional status-first association, not a queued-start continuation.
Only the newest association can transfer to the subsequently arriving prompt.
The observation is separate from the request timing map entries (weakly keyed
by the pane-local projection snapshot). A cached terminal timing is sufficient
evidence even when `agent_start` clears the latest result. Repeated statuses
must neither overwrite that historical binding nor consume the observation.
The arriving request consumes it once and receives its eventual terminal result;
the old request retains its exact terminal timing. New assistant output after
the runtime start confirms an actual same-request retry instead. When an ID
briefly disappears, adoption takes the minimum of the observed start and this
request's pending send start; another retained request cannot supply that start.

A cold map without a binding cannot distinguish long preparation of historical
request U from status-first turn V. It conservatively observes the runtime
without binding U (or a subsequent prompt from status alone). Assistant output
within the current request boundary releases this wait; a no-output terminal
cannot invent either request's duration. This means pre-output phase visibility
and no-output completion timing remain unavailable in that ambiguous case.
Idle history still creates no pending clocks; terminal metadata settles only
matched IDs.
No persistence, IPC, context budgets, pagination, or disclosure semantics change.

## Limitations

The renderer does not receive an authoritative request ID on AgentStatus.
A cold/trimmed window without its earlier owner, or simultaneous replacement
of a reading window and a new submission, remains ambiguous (open P1). A complete
fix needs renderer-owned explicit request-to-turn correlation, including
optimistic-to-canonical identity. Existing `events-slice.ts` receives
`incomingTurnId` at lines 174-178 and canonical user IDs in message start/end
at lines 677-727; a session-scoped mapping could use these without Host/protocol
changes. This patch does not add that mapping because background delivery,
window replacement and session cleanup must be tested together. It does not
claim all identity cases are closed or modify queue-slice/ComposerStatus.

## Validation

`turn-timing-recovery.test.mjs` imports production modules and covers old-active
handoff, queued starting, status-first arrival, real steering, hydration,
reconnect, terminal events and cold restoration. Four initial regressions and
two status-first review regressions (result retained/cleared) failed before
their fixes; both assert unchanged historical duration through new completion.
Three further red-to-green regressions cover pending-time preservation across
an identity gap, conservative cold status-first recovery, and long preparation
released by output. Unrelated pending clocks are explicitly rejected.
`turn-timing-presentation.test.mjs` renders the real transcript
and synthetic store snapshot through React SSR, checking all runtime phase
lanes and same-turn steering. Existing turn-process, reconnect-order and
cold-entry tests remain green. These are isolated synthetic checks, not a
native-app or real-session acceptance claim; no database or model is used.
