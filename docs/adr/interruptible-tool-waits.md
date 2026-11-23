# ADR: Interruptible foreground command and delegation waits

- Status: Accepted (2026-11-12)

## Context

The runtime admitted immediate user input while a tool was active, but the SDK
only consumed that input after the tool batch returned. Explicit TaskWait did
not share the idle delegation wait's wake signal. Bash could therefore prevent
an agent from reading accepted input for its full execution timeout, even when
the command was expected to finish quickly.

## Decision

Separate releasing a waiter from stopping its work. All root Bash calls and
explicit TaskWait calls register with the runtime's steering wake set, in two
tiers. An explicit delegation wait releases on any accepted steering: nothing
is running while the turn waits on children. A foreground command wait releases
only when that message carries an explicit yield, which the Composer sends for
Alt+Enter as `agent/steer` with `yield: true`. Ordinary steering therefore never
shortens a running command's wait, and queued-then-promoted input stays
ordinary. Pending
input is checked at registration as well as on arrival, covering input before
the tool enters its wait; that check only honours unconsumed messages. The
existing SDK loop then consumes input at its
normal next request boundary. Provider requests and unrelated tools retain
their existing behavior; ordinary queued follow-ups remain queued.

TaskWait returns an interrupted result and the actual delegation statuses.
Children are not cancelled and their reports remain available for convergence.

Bash still invokes exactly one tools.execute RPC, with the same permissions,
shell identity, original timeout, host-owned process tree and output limits.
On steering, its waiter returns a running taskId; the RPC stays pending. The
additive Bash actions wait/status/stop address only handles held by that session
runtime. Re-wait is capped at ten seconds and is also steering-interruptible.
Stop uses the original session/tool-call cancellation key, waits up to three
seconds for settlement, and never reports stopped before actual settlement.

The runtime retains at most 32 records, evicting only settled ones. Final host
errors are observed even after yielding; final output is collected through the
same handle without repeating the command. A late mutation outcome is attributed
once to its original command. Explicit user Stop, fatal parent failure and
runtime disposal cancel outstanding foreground commands. Normal turn completion
does not cancel a yielded command. Handles do not survive runtime replacement;
an unknown handle fails with instructions not to relaunch automatically.

The existing Process tool is still the host-lifetime service/watcher facility.
Delegates retain their original foreground Bash execution/cancellation behavior;
parent steering wakes the parent's TaskWait without altering child execution.
No new host RPC, database migration, WMI escape, or OS process ownership change
is introduced.

## Validation

Runtime tests exercise the real SDK loop consuming two steering messages before
the original command completes, explicit TaskWait interruption, input preceding
registration, repeat waits, timeout/error propagation, targeted cancellation and
session isolation. An opt-in Windows integration test uses a separate host with
a temporary data directory and real PowerShell commands: steer while blocked,
reply before releasing the command, collect original output, and stop a second
command by handle. It does not use the user's application or database.

The transcript labels the historical wait as yielded, rather than displaying
success or an indefinitely running spinner. Task control arguments remain in
expanded details instead of the compact row.
