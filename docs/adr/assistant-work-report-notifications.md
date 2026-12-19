# ADR: Assistant work-report notification classification

- Status: Accepted
- Scope: Host notification admission and additive shared notification metadata

## Context

The existing terminal-turn notification path treated an assistant's dispatch
acknowledgment as completed work. Session titles, reply prose, elapsed time and
model tool permissions cannot establish whether a turn consumed a worker report.
The collaboration ledger already records the original task, reversed callback
endpoints, plugin identity and the exact consuming turn.

## Decision

Keep the existing notification table, terminal-turn transaction, `turn_id`
deduplication, inbox IPC, retention and session/turn click destination. An
assistant is identified exclusively by the Host-owned monotonic identity registry
from `assistant_identity.rs`, not by mutable session configuration or naming.

For a completed assistant work-report turn, classify a report only when a persisted
callback targets that assistant and is bound to that exact completed turn. Its
`reply_to_message_id` must resolve to a task with completion notification enabled,
matching plugin, reversed source/target IDs, distinct source and target, and a
terminal outcome. Only a Host-generated `completion` callback qualifies.
Assistant task callbacks do not use the ordinary identical-`message` settlement
substitution: a reply consumed before worker settlement cannot establish final
success at that assistant turn's terminal boundary. Always retaining the existing
completion receipt avoids both lost notifications and text-based inference.
Ordinary sessions retain their existing message-substitution behavior.
Ordinary user-directed assistant turns with visible reply text produce a durable
sidebar unread record with optional `assistantReply: true`, provided the turn has
a user message and no collaboration receipt. Empty/tool-only acknowledgments stay
silent. This metadata does not claim work completion and does not create native
banners or taskbar attention. The normal inbox continues to hide plain successful
completions. `assistantReply` is derived on list reads from the immutable assistant
identity registry when no report snapshot exists; it introduces no table/schema
change or private message content. Existing read/clear/retention semantics apply.
Assistant error turns retain the existing failure notification behavior; ordinary sessions and memory
notifications are unchanged. `createNotification=false` and aborted-turn behavior
remain unchanged.

The terminal insertion response and inbox reads expose additive metadata:

```ts
assistantReport?: { taskMessageId: string; callbackMessageId: string };
assistantReply?: boolean;
```

`kind` stays `task.completed`. Neither callback content nor the original task or
worker result is copied into the notification. Renderer/Electron may localize a
report-specific label from this metadata; they must not infer provenance from
text. The Host snapshots the verified two-ID object into its private
`host.notification.assistant-report.v1` KV namespace keyed by notification ID,
in the same transaction as terminal turn and notification insertion. Inbox reads
use that snapshot, so deleting the worker and cascading its original task cannot
erase an already-issued report's classification. No table or schema-version bump
is needed. A persistent notification-delete trigger removes the KV snapshot on
clear, retention (including boot maintenance), and session cascades. No new
notification IPC is added; there is no existing notification-get RPC, so list and
terminal insertion are the current notification projections.

## Consequences and verification

The completed turn is proof of consumption even if collaboration settlement has
not updated the callback status yet. Thus recovery of a running receipt after a
crash does not erase a committed report's metadata. Multiple matching receipts
on one turn select a stable callback ID; insertion still deduplicates by turn.

Focused Host tests cover valid correlation, mismatched plugin/endpoints/task or
turn, stale and self callbacks, early-message/completion ordering, silent initial
acknowledgments, visible assistant failures, ordinary sessions, atomic rollback,
notification gating, duplicate insertion, privacy, and metadata/read state after
restart. Native visual/E2E verification is separate.

Assistant task settlement always returns the same persisted completion receipt,
even after an identical early message was consumed or the inbox was cleared.
Only the Host-owned notification metadata snapshot is added to `kv`; no worker
content, model-supplied provenance or permission grant is persisted there.
The deliberate trade-off is one normal completion callback turn after an early
worker message; that early message does not itself produce a report notification.

## Lifetime boundary

The snapshot is taken at authoritative terminal correlation, not before callback
admission. If the worker is deleted before that point, the original task join is
unavailable and the Host conservatively does not issue a report notification.
Supporting that earlier-deletion ordering would require independently bound,
Host-owned admission provenance for both queued and steered callback delivery,
plus its own lifecycle cleanup; this narrow fix protects already-issued reports.
Notifications created by the earlier unsnapshotted development implementation
are not backfilled from possibly missing ledger rows. No production profile data
is migrated or rewritten.

Deletion/reopen, read-state retention, clear/cascade/runtime and boot pruning,
snapshot-write rollback, and rejected app-settings provenance have focused tests.


## Amendment: Assistant-entry identity projection

Unread routing previously needed a full controller snapshot after opening the
primary assistant. That snapshot shares the task scheduler queue, so a slow drain
prevented transcript selection even though open itself had a safe fast path.
Return registered identity IDs alongside the existing open result instead. This
reuses the controller-owned source and restart fence without weakening ownership
or moving scheduling to the renderer. Making the full snapshot concurrent would
risk task-state consistency; skipping older-identity notifications would change
the unread destination contract. The additive response keeps old consumers valid
and leaves a snapshot fallback for older Main responses. Full overview snapshots
remain serialized; response lists are detached and are never persisted.
