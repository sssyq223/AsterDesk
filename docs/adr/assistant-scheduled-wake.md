# ADR assistant-scheduled-wake: Personal assistant scheduled wake

- Status: Accepted; current initiative/context changes are source-only
- Date: 2027-01-01

## Context

The retired natural-follow-up feature used rule-based intention extraction and
static questions. Scheduled wake instead makes an explicitly authorized, bounded
model decision using the latest personal-assistant conversation. Old consent
must not authorize paid background calls. Schema 49 retires the old natural
follow-up sender; its migration and historical ADR are documented separately.
Reminder check-ins and ordinary executable tasks are not retired by this change.

## Decision

Reuse the existing `AssistantTasks` file ledger, controller state, serialized
controller queue and controller timer. A wake is a task with `mode: "wake"`
(internal `kind: "wake"`), not another scheduler, worker or database task ledger.
Missing `mode` remains `execute`, preserving existing dispatch semantics.
Only one pending wake belongs to the current primary personal assistant; a
fresh registration replaces it. The title, time and private prompt are visible
in the native panel, not inserted as an owner message.

Consent is off by default and independent of previous rule-follow-up settings.
The native personal-assistant toolbar's **Scheduled wake** panel explains paid
model use before **Enable paid automatic wakes**. Only the native main frame
may enable, resume or request **Run now...** with **Confirm paid run**. Control
mutations compare `expectedRevision`; stale commands reload state, never retry
a paid call. Models may propose, cancel or pause a wake through
`AssistantProposeTask`, but models, plugins and remote clients cannot enable,
resume or run it immediately.

The ordinary coordinator receives a bounded read-only wake decision snapshot
on each turn, refreshed on reused runtimes. This removes guesswork about native
consent, manual pause, existing appointments and remaining automatic starts.
It assesses useful unfinished work in the same model call rather than adding a
second intention pass or extraction ledger. Snapshots are advisory, not grants;
controller admission still rechecks current authority. Missing/invalid snapshots
clear earlier availability without breaking ordinary chat. Independent policy
must not override persona boundaries or expand wake consent into worker actions.

Pause/off persist the gate, cancel pending wakes and immediately invalidate and
abort in-flight generation. Resume/re-enable does not resurrect cancelled work;
schedule a fresh wake. Normal owner conversation preserves a pending wake and
refreshes its context. A new owner input during generation invalidates that
draft; it is not permission to publish against an obsolete conversation.
History changes and primary-assistant replacement also fence stale output.

At dispatch, Main obtains Host-verified owner-input fences and fresh complete
messages via `session.wakeContext`, then invokes an isolated runtime operation
with the current assistant model and persona. The runtime stages
`{ text, nextWake }`; it does not run a normal conversation turn. It has only
bounded read-only task/reminder snapshots, no action/delegation/file/browser,
memory-write, notification or transcript-write capability. Its transient model
request is not a durable owner message and creates no owner-input receipt.

Main checks consent, generation identity, current owner input and idle state
again before `session.appendWakeMessage`. Host atomically checks assistant
identity, trusted input fences, idle/queue state and message-ID deduplication
before appending one complete assistant message. No owner receipt, worker
completion callback, execution report or system notification is produced.
A committed trusted owner input immediately aborts in-flight generation without
cancelling pending appointments. Publication and successor scheduling check
verified owner receipts plus an opaque bounded-history revision, so editing or
deleting assistant history also invalidates staged drafts. Stale results, pause,
revocation, cancellation, queue activity, model or session switch discard output
and successors. A visible reply waits for fresh owner input and never creates
a successor, even if the model proposes one. A trusted owner input resets the
silent/waiting gate, but never creates a wake or overrides manual pause/off.

Scheduled times require an explicit timezone offset, at least 30 minutes ahead
and at most seven days ahead. Automatic starts are limited to four per local
calendar day and 08:00 inclusive to 22:00 exclusive in the stored local timezone;
count starts, not only successful messages. The app and desktop must be awake.
A confirmed manual run can execute a pending wake without waiting for its due
time, outside automatic hours or beyond the automatic daily cap; it is still
forbidden while off/paused and does not bypass identity, idle or input fences.
There are no automatic retries or crash replays of started/reserved paid work.
The scheduler expires wakes more than two hours late rather than catching up.

## Consequences and alternatives

This keeps scheduling lifecycle ownership in the existing controller and leaves
SQLite/transcript authority with Rust Host. Using the ordinary user-prompt or
worker-report path would invent owner consent and trigger unrelated completion
behavior; a second timer/ledger would introduce competing lifecycle owners.
Staging and fencing can discard already-paid output after a correction or
pause. Preserve usage/error accounting even when nothing is published. Missing
atomic publication integration must fail closed before spending a model call.

## Implementation and delivery status

The controller enforces native revision CAS and explicit paid confirmation.
Generic task controls cannot bypass the native manual-run boundary. Cancellation
propagates through Main and the isolated runtime; errors do not count as silence.
The daily reservation is persisted before dispatch and interrupted work is never
replayed. Main resolves the current selected model/persona and bounded read-only
snapshots on dispatch, with selected-only OAuth bindings.

Deterministic tests cover the native panel, controller, restricted runtime and
isolated Host publication path. Earlier isolated packaging is not evidence for
the current initiative/context changes; packaging and live-provider acceptance
remain separate, and source changes do not update running builds.

## References

- [IPC and private Host contracts](../spec/03-runtime/01-ipc-protocol.md#personal-assistant-scheduled-wake)
- [Runtime lifecycle and bounds](../spec/03-runtime/02-agent-runtime.md#personal-assistant-scheduled-wake)
- [Concrete testing steps](../assistant-scheduled-wake-testing.md)
- [E2E acceptance](../spec/06-delivery/04-e2e-test-plan.md#e2e-assistant-scheduled-wake)
