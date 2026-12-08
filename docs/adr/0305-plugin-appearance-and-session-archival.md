# ADR 0305: Plugin appearance preferences and durable session archival

- Date: 2026-12-08
- Status: Accepted and implemented

## Context

Isolated companion plugin documents hard-code their fonts and cannot receive
the user's shell tint through the existing appearance echo. Per-input workers
also accumulate in the sidebar because the desktop controller offers creation
but no non-destructive archival operation. RACP's similarly named placeholder
is a separate surface and is not changed by this decision.

## Decision

Extend `PluginAppearance` with optional non-secret `typography` and `colors`
fields. Main normalizes these from the same settings used by the renderer and
includes runtime theme variable overrides in the sanitized theme CSS echo.
Initial reads and existing appearance events carry the same payload. Older
plugins ignore the new fields; newer plugins retain defaults on older hosts.

Expose `session/archive` through the existing desktop controller as a reversible
write. Electron holds the existing per-session operation lock and rejects active
turns. Host-core checks durable running/queued/waiting state and updates only the
archive bit in the existing sidebar preferences under its RPC lock. No session,
message, tool receipt, model context or project is deleted or recreated. Optional
`skipPinned` preserves explicitly pinned sessions during automatic cleanup.
The renderer receives the archive result through the existing session-change
event and applies the existing store action so its persistence cache agrees.

Companion archives only a correlated completed job after its business settlement
is saved. Unknown, failed, running and permission-waiting jobs remain visible;
the empty template is never archived. A cleanup error cannot replay a prompt.
Existing historical workers are not bulk processed during upgrade.

## Consequences

Appearance and archival stay within their existing ownership boundaries. No new
database schema, model harness, credential access or private database editing is
introduced. Archive support needs the updated host; plugins report unsupported
or failed cleanup while preserving results on older hosts. Fixed worker surface
replacement and full DSH feature parity remain separate follow-up work.
