# Assistant scheduled wake testing

Date: 2027-01-01
Status: Acceptance instructions for work in progress; not a test result

Scheduled wake is not yet packaged or installed. Existing running builds are
unchanged; a missing toolbar entry in an older build is expected. Use an
explicitly built candidate containing this work, not the owner's running app.
The [ADR](adr/assistant-scheduled-wake.md) records the native CAS, paid
confirmation and restricted runtime boundaries.

## Safety and prerequisites

Use a disposable test profile with synthetic assistant conversation and an
exact-candidate Host binary. Do not reuse user data, credentials or providers.
Automated tests use fixture/model boundaries and the isolated Host, not a paid
service. Manually launching a candidate app and confirming a real model call
requires explicit authorization; these instructions do not grant it. Record the
candidate revision, base revision, profile isolation and actual checks/results.
No packaging, installation or live-provider acceptance is implied by unit tests.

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
   “My desk is already tidy; there is nothing left to check.” Verify pending is
   preserved. Run it with confirmation: latest context must include completion;
   expect silence rather than the obsolete desk question. A real-model wording
   check is semantic acceptance; also use a deterministic silent fixture.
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
node --test apps/desktop/test/assistant-wake-schedule.test.mjs apps/desktop/test/assistant-wake-ipc.test.mjs apps/desktop/test/assistant-wake-model.test.mjs apps/desktop/test/assistant-wake-runtime.test.mjs apps/desktop/test/assistant-wake-panel-browser.test.mjs
pnpm --filter @asterdesk/agent-runtime exec vitest run src/assistant-wake.test.ts src/assistant-wake-sidecar.test.ts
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

See the [IPC contract](spec/03-runtime/01-ipc-protocol.md#personal-assistant-scheduled-wake),
[runtime contract](spec/03-runtime/02-agent-runtime.md#personal-assistant-scheduled-wake)
and [E2E plan](spec/06-delivery/04-e2e-test-plan.md#e2e-assistant-scheduled-wake).
