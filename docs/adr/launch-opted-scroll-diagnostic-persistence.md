# Launch-opted transcript scroll diagnostic persistence

- Date: 2026-12-23
- Status: Accepted

## Context

A manual, memory-only recorder missed a real running-session switch because the
user launched the diagnostic build without starting its DevTools control. The
historical displacement recorder used a launch flag and automatic local JSONL.
Normal users must not incur diagnostic geometry reads or persistent recording.

## Decision

Retain the bounded geometry recorder and its unchanged scroll decisions. Only
`--scroll-diagnostics` opts a process into automatic persistence. Main forwards a
private boolean through sandboxed preload before first React layout; a dedicated
renderer service owns one bounded queue, one in-flight request and a one-second
flush timer. It does not own transcript state or place scroll writes.

A narrow IPC channel is accepted only from the main window. Main independently
checks the process opt-in and validates a strict geometry/structure allowlist before
serialized filesystem appends. Main owns these diagnostic files alongside the
existing logs; no renderer filesystem access or host database access is added.
The log rotates at 2 MiB with one backup. Batch size, rate and pending I/O are
bounded. Failures remain observable, and capture/drop metadata distinguishes
renderer reloads and missing records. Nothing is uploaded.

### Row attribution amendment (2026-12-23)

Cache-to-durable replacement emits diagnostic-only before/after signals. Visible
panes compare bounded row snapshots at that boundary and subsequent layout
signals; hidden and disabled panes are not measured. Row IDs are ephemeral numeric
aliases, not persisted message IDs. Only fixed structure categories, counts and
geometry survive the IPC allowlist. Row entries are chunked at forty and transport
batches split beneath the existing byte cap. This does not change transcript
projection, replacement decisions or scroll compensation.

## Alternatives

- Keep manual DevTools export: low implementation cost but repeats the missed
  capture and clipboard handoff that prompted this change.
- Restore the entire historical subsystem: brings unrelated attribution code
  and obsolete contracts back instead of using current scroll writer seams.
- Record on every launch: unnecessary overhead and persistence for normal use.

## Consequences

A dedicated shortcut can be tested by launching and switching sessions, without
console commands. Normal launches retain disabled behavior. Existing session
and runtime ownership remain unchanged, so the diagnostic build cannot take
over a running reply without restarting that application. Crash/unload flushing
is best effort; acknowledged batches are on disk. The executable acceptance test
uses synthetic sessions, a private Electron profile and real preload/IPC/disk.
