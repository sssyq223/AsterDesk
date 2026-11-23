# ADR: Coarse live retry visibility for collaboration

- Status: Accepted for implementation; packaged acceptance pending.

## Context

A real proxy-disconnection trial showed a worker reconnecting while the
coordinator's `SessionTask status` query only reported `running`. Delivery
settlement is not a model-connection health signal.

## Decision

Keep Host-owned durable delivery status and database schema unchanged. Extend
`SessionCollaborationSummary` additively with an optional `activity` object:
`{ state: "retrying", messageId, turnId }`. Electron projects existing runtime
`AgentStatus.activity` only for a running receipt whose session and nonempty
turn identity match. Retry backoff and a retry request awaiting the model count;
normal activity, permission waits and stopped runtimes do not. Both the plugin
status query and receipt-specific desktop card use this projection. Settled
and queued receipt reads do not query live runtime activity.

The alternative of adding a persisted `retrying` delivery status would mix
transient transport state with durable settlement and require needless schema
and callback changes. Relaying raw provider errors would expose unnecessary
technical details. This projection adds neither.

## Consequences

The card can show connection trouble and the coordinator can answer truthfully
without polling full transcripts. Old cards cannot borrow another turn's retry
state. Runtime read failures fall back to the durable receipt; absence of a
hint is not proof of healthy connectivity. No automatic redispatch, model
failover, new permission, callback or per-retry notification is introduced.
