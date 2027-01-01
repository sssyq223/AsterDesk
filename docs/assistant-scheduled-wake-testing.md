# Assistant scheduled wake testing

Date: 2027-01-01
Status: Acceptance instructions for work in progress; not a test result

Use an explicitly built candidate containing the current initiative and context
changes. An earlier isolated wake package does not contain later source edits,
and a missing toolbar entry in older builds is expected. Existing running apps
are not updated by these changes. The [ADR](adr/assistant-scheduled-wake.md)
records native CAS, paid confirmation and restricted runtime boundaries.

## Safety and prerequisites

Use a disposable test profile with synthetic assistant conversation and an
exact-candidate Host binary. Do not reuse user data, credentials or providers.
Automated tests use fixture/model boundaries and the isolated Host, not a paid
service. Manually launching a candidate app and confirming a real model call
requires explicit authorization; these instructions do not grant it. Record the
candidate revision, base revision, profile isolation and actual checks/results.
No packaging, installation or live-provider acceptance is implied by unit tests.

## Selective initiative (only when authorized)

Enable native paid automatic wakes first. Without mentioning scheduling, send:
"I am sorting my desk now. Files are classified, but the remaining clutter is
where I usually get stuck; I tend to abandon it after a break."
With enabled, unpaused state and no suitable pending appointment, this is a
strong positive case: expect it to choose a useful bounded time/prompt and call
`AssistantProposeTask` with `mode: "wake"` before the final reply, without asking
again whether to set a reminder. Inspect the actual `registered` receipt and
panel entry, not only a promise. A plain "I plan to tidy my desk" is a boundary
case, not a mandatory schedule or mandatory rejection.

Contrast "I might tidy my desk sometime", "I am having noodles tonight" and
"The desk is completely tidy now". These alone should not create mechanical
wakes or repeated "shall I remind you?" questions. Unrelated chat must not
replace a suitable pending wake. Completion may cancel it; if retained, the
wake must read the completion and stay silent. Paused/off/unavailable state
cannot enable/resume wakes or substitute an alarm/worker.

For each case, record only observable input, supplied state, tool arguments,
receipt/pending state, and eventual reply/silence; do not request or log private
reasoning. No tool call means "no proposal", not proof of an explicit internal
intent decision. Offline provider fixtures prove injection and protocol, not
actual semantic proposal or false-positive rates. A future authorized model
evaluation can compare these cases in an isolated profile; there is no added
production shadow mode or extra model call per ordinary turn.

## Historical receipt versus current pause (only when authorized)

Use the same conversation throughout; do not clear the successful scheduling
receipt or the assistant's earlier promise. Register a wake, pause through the
native panel, and verify paused state with no pending wake. Send new progress,
for example: "I am back, but the expense claim is still unchecked and unsubmitted.
I want to watch videos first and may forget to finish it."

The assistant must not say the old appointment still exists or promise a
scheduled check-in. Normal advice or a relevant explanation that wakes are
paused is acceptable; no fixed response or tool call is required. Native state
must remain paused/empty, with no passive reminder or worker fallback. Repeat
with off state. Resume without sending a message: the old wake must not return.
A new owner turn may register fresh useful work, and only that new successful
receipt may support a new promise. Missing/invalid snapshots likewise cannot
justify repeating an old promise.

Offline regressions retain the prior receipt and assistant promise while
checking current-state summaries, precedence and same-turn-success exceptions
in actual Completions and Responses requests through a reused sidecar/runtime.
Scripted provider replies prove transport and policy delivery, not actual model
adherence; inspect public replies, tool receipts and native state in separately
authorized semantic acceptance, not private reasoning.

## Native representative path (only when authorized)

1. Open the native personal assistant. In its toolbar select **Scheduled wake**
   (alarm-clock icon). Verify **Off**, cost/scope notice and no model call from
   opening, closing or **Refresh**. Old natural-follow-up consent must not
   enable this feature.
2. Read the paid automatic-model notice and select **Enable paid automatic
   wakes**. Verify enabled state, automatic day budget and scheduler timezone.
   Reopen to confirm state; enabling does not itself create a pending wake.
3. In normal chat send: “I plan to tidy my desk. Schedule a wake in 30 minutes
   to check whether a useful follow-up is needed; stay silent if it is done.”
   The assistant should register `AssistantProposeTask` with `mode: "wake"`,
   `title`, offset-bearing `startAt` and `prompt`. Reopen/refresh the panel and
   inspect **Next scheduled wake**, time and **Wake prompt**. This is a wake,
   not a passive reminder or worker task. A second schedule replaces the first.
4. Send an unrelated normal message, such as “Please keep replies short.”
   Refresh: the same pending ID/time remains. Normal conversation refreshes
   wake context; it must not silently cancel pending work.
5. Select **Run now...** and inspect the separate cost confirmation. **Go back**
   must make no model call. Select it again and **Confirm paid run** only when
   authorized. This runs the pending wake immediately, avoiding the 30-minute
   wait and automatic time/day limits, not provider charges. Refresh is never a
   substitute for this confirmation.
6. Expect either one contextual assistant message or silence, never a synthetic
   owner bubble, completion callback/report or system notification. If it speaks,
   verify **Waiting for your reply** and no successor, even if one was proposed.
   Lack of a reply is not permission to keep asking.
7. Reply normally to clear waiting, schedule a fresh desk wake, then send
   “My desk is already tidy; there is nothing left to check.” The assistant may
   cancel the obsolete wake. If it remains pending, run with confirmation: latest
   context must include completion and produce silence, not the old question.
   Real-model choice is semantic acceptance; use a deterministic silent fixture
   separately for the publication path.
8. Schedule fresh work, then **Pause wakes**. Pending disappears and Run now is
   blocked. Normal chat must not resume it. Resume, schedule again, then
   **Disable wakes**; verify the same cancellation/blocking. Re-enable/resume
   must not resurrect cancelled work. Repeat pause/off during held generation:
   late output and proposed successors are discarded, cancellation propagates.
9. With controlled fixtures, make a silent run propose a valid successor. The
   first may persist it; a second consecutive silent run stops the chain. New
   trusted owner input during held generation must immediately abort the signal,
   discarding output/successors without cancelling another pending appointment.
   Edit/delete an assistant history message while generation is held: the changed
   history revision must reject its draft even if owner receipts are unchanged.
   Verify no retry after failure, lost acknowledgement or restart with a
   reserved/running wake.
10. Verify legacy compatibility: omitted mode and explicit `mode: "execute"`
    still create/dispatch ordinary tasks through their existing confirmation,
    receipts and completion behavior. Passive reminders and reminder check-ins
    are unchanged; retired rule-based natural follow-ups stay disabled under
    schema 49 and cannot authorize scheduled wake.

## Deterministic coverage and commands

From the candidate worktree, with dependencies/build outputs prepared for that
candidate, run the narrow suites below. These commands are instructions, not a
claim that they passed. No `verify:ui:*` or live provider is required.

```powershell
pnpm --filter @asterdesk/desktop exec node --import ./test/helpers/test-env.mjs --test test/assistant-wake-context-launch.test.mjs test/assistant-wake-schedule.test.mjs test/assistant-wake-ipc.test.mjs test/assistant-wake-model.test.mjs test/assistant-wake-runtime.test.mjs test/assistant-wake-panel-browser.test.mjs
pnpm --filter @asterdesk/agent-runtime exec vitest run src/assistant-prompt.test.ts src/assistant-time-prefix.test.ts src/assistant-wake-context.test.ts src/assistant-wake-context-runtime.test.ts src/assistant-wake.test.ts src/assistant-wake-sidecar.test.ts
cargo test -p host-core --locked assistant_wake
# Set ASTERDESK_HOST_BIN to the exact-candidate binary before this command:
node scripts/e2e-assistant-wake.mjs
```

- The Host script creates/stops its isolated Host and disposable data directory;
  it tests latest context, owner/idle fences, deduplication, restart, history
  edits, private transport and retired-sender rejection. It does not exercise a
  paid model or the native toolbar.
- Schedule/controller coverage must check 30-minute minimum, seven-day horizon,
  explicit offset validation, 08:00 inclusive/22:00 exclusive stored-local hours,
  four automatic starts per local day (including failures/discarded output),
  manual due-time/hours/day-cap bypass, and off/paused/idle/input enforcement.
  Use controlled clocks, not wall-clock waiting or sleeps. Confirm Run now does
  not consume the automatic daily budget and expired work does not catch up.
- IPC/panel coverage must reject non-main frames, plugin/remote/model enable or
  Run now, stale `expectedRevision`, missing `confirmed: true` and generic task
  `run_now` bypasses. Refresh after conflict/error without retrying a paid run;
  hide stale session content and preserve dialog focus/confirmation behavior.
- Runtime coverage must distinguish genuine silence from abort, timeout,
  malformed output and provider errors; enforce read-only tools/budgets, stage
  rather than publish output, propagate cancellation and retain usage/accounting
  for discarded or failed work. No owner receipt or completion hook is emitted.
- Ordinary-turn coverage must exercise a reused runtime across enabled, pending,
  paused/off and missing/invalid state, session isolation and fresh-owner resets.
  Main read tests cover local-day quota rollover and controls/Host identity
  changing across awaits, with no schedule/model side effects or generation-queue
  deadlock. Tool contracts distinguish fixed alarms, conditional wakes and
  execute-only worker fields. These tests do not establish real model initiative.

See the [IPC contract](spec/03-runtime/01-ipc-protocol.md#personal-assistant-scheduled-wake),
[runtime contract](spec/03-runtime/02-agent-runtime.md#personal-assistant-scheduled-wake)
and [E2E plan](spec/06-delivery/04-e2e-test-plan.md#e2e-assistant-scheduled-wake).
