# ADR 0252: Host turn-end event for plugins

- Status: Accepted
- Date: 2026-09-13
- Deciders: AsterDesk core
- Related: [D422](../spec/08-meta/decisions-log.md) · [ADR 0005](0005-user-installable-plugin-system.md) · [ADR 0040](0040-plugin-resident-services-and-message-bus.md) · [ADR 0213](0213-persist-host-owned-turn-queue.md) · [ADR 0235](0235-domain-facades-and-architecture-budgets.md) · `07-plugins/03-plugin-api.md` · `07-plugins/13-plugin-permissions-matrix.md`

## Context

A plugin that drives a GUI — a notification surface, a launcher, a work-panel
view — can already observe `workspace:changed`, `plugin:settingsChanged`, and
`session:modelChanged`, but nothing told it when the host turn it was reacting
to had actually finished. Plugins fell back to idle timers, which are wrong in
both directions: they fire during a long tool call, and they fire again for a
turn that ended moments earlier.

The host already owns this fact. One turn teardown path resolves the durable
`session.endTurn` row with `completed`, `aborted`, or `error` for the turn
created by `session.beginTurn`. What was missing was a published identity and a
published boundary: the plugin tool context declared `turnId`, but the host
never populated it, so a plugin could not correlate a late tool result with the
turn that requested it.

## Decision

1. **`session:turnEnded` is a host event.** Payload is
   `{ sessionId: string; turnId: string; reason: "completed" | "aborted" | "error" }`,
   delivered to plugin processes exactly like `workspace:changed` and
   `session:modelChanged`, and (like `workspace:changed`) to plugin panel pages
   and docked views.

2. **Once per turn actually started.** The event is emitted at the end of turn
   teardown, after the durable `session.endTurn` attempt, and only for a turn
   created by `session.beginTurn`: a user submission, an approved plan
   execution, or a scheduled run. A queued item that never started produces no
   event. The announcement is claimed once per `(sessionId, turnId)`, so a
   second terminal event for the same turn joins the first claim rather than
   announcing again.

3. **Turn identity is authoritative.** The finalizer is called with an explicit
   `turnId` and never infers one from whichever turn happens to be active, so a
   late terminal event from an earlier turn cannot settle a newer one, and a
   terminal event carrying no identity settles nothing at all. Plugin tool
   contexts are populated with the same `turnId`, forwarded unchanged from the
   host.

4. **No new permission.** The event travels on the existing plugin event
   channel to every loaded plugin, and subscribing to an unknown event name does
   not error.

Explicit non-promises: there is no ack and no replay. The host broadcasts once
per started turn; a plugin that is alive and subscribed receives it once.
Delivery that races a plugin crash, reload, or host quit is not guaranteed, and
receiving the event does not mean that every in-flight tool of that turn has
exited — late results can still arrive, so cleanup must be serialised or scoped
by `turnId`. A helper that only releases its own resources must not fabricate a
host turn end, and a graceful stop keeps the existing `completed` boundary.

## Consequences

- Plugins settle turn-scoped UI, notifications, and bookkeeping from the host's
  own terminal state instead of guessing with idle timers.
- The event bounds the turn, not the individual tool calls, so a plugin must
  still treat late tool results as valid.
- The announcement is one call made from one finalizer that validates turn
  identity, requires no `await` before it claims the turn, and runs after the
  local teardown. Each of the three delivery surfaces isolates its own
  senders, so one unreachable recipient cannot suppress the others, and a
  failed or timed-out durable write does not suppress the announcement.
- Turn-scoped cleanup that ignores `turnId` can settle the wrong turn;
  the tool context's `turnId` now makes correct scoping possible.
- No published release emits this event yet: the first release that contains it
  has not shipped, and 0.14.8 does not include it. A plugin that depends on it
  must require the release that actually ships it, and must not assume 0.14.7 or
  0.14.8.

## Alternatives rejected

### Poll a session API for the active turn

Reading session state on a timer would need `session.read`, would hand a plugin
the conversation it does not otherwise see, and would still leave the end
boundary to guesswork — the event carries no more than the identity and reason
the host already owns.

### Release the plugin per invocation

Unloading a plugin when its turn ends ties turn end to a lifecycle event that
also has to survive reload, crash, and quit, and would drop the resident
services and panel state a plugin holds across turns.

### Raise the idle timeout

A longer silence threshold detects turn end later and still cannot distinguish
"a tool is thinking" from "the turn is over"; it also delays exactly the
completion signal a GUI plugin exists to deliver.

## Amendment: renderer cleanup after sidecar loss

An unexpected sidecar exit previously settled Main and Agent Host but only
announced the end to plugins. The renderer retained session-local running,
retry activity and turn identity; a global host-status change is not terminal
proof for any particular session.

The crash path now supplies a typed `AGENT_UNAVAILABLE` terminal error to the
existing finalizer. Its once-per-turn claim broadcasts the existing `error`
envelope with `sessionId` and `turnId` after the durable settlement attempt and
before releasing active ownership. Broadcasting after release would be dropped
by the stale-terminal guard. Ownership is checked again after every await;
a replacement turn receives no old terminal. No new IPC contract is introduced.

A normal terminal that already claimed finalization wins unchanged. Repeated
exit callbacks and notifications from a dead/replaced transport cannot publish
another terminal or fabricate successful completion. Intentional disposal and
shutdown do not synthesize failures. Existing durable `aborted` semantics,
approval interruption, checkpoint recovery, plugin announcement and queue-hold /
wakeup ordering are retained; renderer cleanup uses its existing error reducer.

RPC rejection can claim finalization before exit cleanup, including approved
execution dispatch, continue, prompt preparation, durable user-row append and
prompt dispatch failures. Every `error` finalization therefore supplies its own
fallback terminal without depending on a later crash caller joining. Runtime
terminal persistence records a delivery receipt on that same finalization,
even when joining an existing claim; this suppresses duplicate fallback events.
Receipts are released with the claim. Tests cover both in-flight and already
released error finalizations before exit, late runtime error receipts and newer
turn ownership. Ordinary abort/host-loss semantics are not generalized here.

Acceptance scenarios are executable in
`apps/desktop/test/sidecar-terminal-cleanup.test.mjs`: retrying session crash,
unaffected renderer session, multiple active sessions, replacement during
approval abort or durable finalization, duplicate exit, intentional disposal,
old transport exit/late success, and normal completion racing a crash. These use
production sidecar/finalizer/coordination/Agent Host/renderer modules with
synthetic transport and Host RPC boundaries, not live sessions or providers.
The existing queue-finalization suite covers FIFO and explicit hold/resume.

## References

- `apps/desktop/electron/main/runtime/plans.ts` — `finishTurn`, the single
  teardown entry every terminal path funnels through
- `apps/desktop/electron/main/runtime/session-coordination.ts` — turn identity,
  the abort lock, and the shared busy check
- `apps/desktop/electron/main/services/plugin-services.ts` — `announceTurnEnded`
- `apps/desktop/electron/main/plugin-runtime.ts` — `broadcastEvent`
