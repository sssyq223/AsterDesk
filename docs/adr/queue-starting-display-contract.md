# ADR: Queue starting presentation: evidence gate

- Status: Diagnostic decision; no production behavior change.

## Context and finding

A synthetic `applyQueueChanged({ dispatch: { status: "starting", entry },
entries: [entry] })` does produce both the provisional user bubble and an ordinary
queue card. `queue-slice.ts:880-892` inserts the bubble, while `:371-391` does not
classify it as `presentedInTranscript`. A later identical snapshot preserves the
card. The new `queue-starting-display-contract.test.mjs` characterizes this case;
it is not a regression test claiming that the synthetic event is Host behavior.

The actual Host does **not** emit this snapshot for the dequeued record:
`packages/agent-host/src/agent-host.ts:1042` awaits `queue.shift`, then `:1056`
emits starting. `:1022-1025` obtains entries from the current queue;
`:894-907` reads only queued records. `turn-queue.ts:189-193` removes the head.
`apps/desktop/electron/main/agent-host-bridge.ts:268-269` forwards those entries
without adding the dispatch entry. Existing real-bridge tests in
`queued-turn-finalization.test.mjs:636-677` assert empty starting entries while
runtime preparation is held, for both accepted and failed dispatches. Failure
also does not requeue the removed record (`agent-host.ts:1085-1097`).

## Other reproducible path and limits

With a genuine Host-shaped starting event in the active session, the slice
publishes an intermediate state: runtime insertion at `queue-slice.ts:892`
occurs before queue replacement at `:908-911`. `session-runtime.ts:302-305`
publishes the user bubble while the old card remains. After the handler returns
the card is gone. Tests reproduce this active-session intermediate publication;
background cached transcripts update without that publication (`:308-314`).
Different IDs with identical text remain independent. Whether React actually
paints that intermediate publication, or whether the reported persistent
duplicate has another source, is **not established**.

## Decision

Do not add sticky starting-ID suppression or content-based deduplication based
on an event shape this Host does not produce. No queue data, admission/ACK,
retry, receipt, or canonical-echo behavior was changed. Failed-start tests verify
identity-safe retraction, including an artificial returned queue row and a
canonical echo. Immediate, lost-ACK, cleanupPending, and receipt reconciliation
coverage remains green. A presentation fix needs a captured event/publication
trace proving the applicable path; no live session, database, or model was used.
