# ADR 0187: Focus-Aware Native Task Notifications

- Status: Accepted
- Date: 2026-09-08
- Related: ADR 0107, D117, D350, E2E-065, E2E-065a
- Note: The native IPC field is `kind` (`task` | `interactive`). A duplicate
  0187 that named the same field `source` was withdrawn.

## Context

Durable task completion rows are created for a focused background session, but
the renderer and Electron main shared one native notification request with
interactive ask/permission/plan prompts. Suppressing native output based only on
the current session therefore showed a completion banner while the app was
focused on another session, violating D117 and E2E-065.

## Decision

Updated 2026-11-20 to match the current completion policy and remove the
renderer dependency in native delivery. The earlier unfocused-only policy
below is historical context, not the current contract.

The Electron-only native notification request has a `kind`: `task` or
`interactive`. Task outcomes are eligible even in the focused current session,
as well as when the window is hidden, minimized, or unfocused. Interactive
prompts retain their previous rule: suppress only the
exact visible focused session, while a focused background request remains
visible so the user can answer it.

Main formats task copy from the shipped catalogs and delivers directly from
the Host completion event, before attempting renderer delivery. The renderer
only updates its inbox; it no longer forwards task notifications back to Main.
A bounded process-local ID fence prevents duplicate banners and sounds from
concurrent announcements. No historical inbox is replayed at startup.

The runtime's existing focus-independent durable insertion policy is unchanged.
Host deduplication and private-assistant report eligibility remain authoritative.
Plugin-native notifications remain on their separate permission-gated path.

Windows notification shortcuts use the application window ICO, while notification
header identity uses a dedicated PNG derived from the same canonical logo. Requests
enable the system notification sound (`silent: false`) by default. The optional
profile-local sound preference can silence native audio or use a Main-owned
custom player; see [notification sound preferences](notification-sound-preferences.md).
Production startup
repairs the owned Start Menu shortcut's target, icon, and AppUserModelID;
development and isolated profiles do not modify the user's shortcuts. Windows
notification settings remain authoritative for native delivery. System mode
honors OS notification sounds and Do Not Disturb. Custom audio is ordinary
application playback, independent of notification-sound/Do Not Disturb policy,
and remains subject to system/application output volume and device mute.

Presentation amendment (2026-12-06): task and interactive Windows banners use
header-only application branding, with no additional body image. The platform
owns the header icon dimensions. Completed titles use the conversation name
alone; localized body text supplies status and the next action. Audio follows
Settings > Notifications; Follow system retains the OS sound policy. Windows unread overlays
use pre-rendered PNG cells because Electron nativeImage rejects SVG.

Read acknowledgement amendment (2026-12-06): returning focus or visibility to
a loaded current conversation acknowledges its ordinary terminal notifications
through the existing durable mark-read path. Selecting a chat or receiving a
result in that focused view also reconciles read state. Other sessions, pending
transcript loads and pending memories remain unread. Overlapping focus and
visibility acknowledgements coalesce per record, and a session/focus change
stops subsequent reads. Assistant reports retain their explicit navigation
snapshot and existing focus acknowledgement path. Native delivery eligibility,
durable insertion and activation policy are unchanged.

Attention lifecycle amendment (2026-12-06): the Windows taskbar counts new
background unread announcements until the user returns to the visible focused
application, independently of durable inbox read state. Historical totals do not
repopulate attention after refresh or restart. Main retains interactive native
handles by request/proposal ID and dismisses the exact handle after a successful
answer, or when its conversation becomes visible and focused. Failed answers
and stale Host replies do not dismiss requests. Existing IPC and approval
contracts are preserved. This separates application attention from durable inbox
state and avoids clearing unread work in other conversations.

Header resource amendment (2026-12-06): shortcut ICO extraction produced a much
smaller visible header mark than the packaged reference notification. Register a
tightly framed 256px PNG through Win32 `AppUserModelId` display metadata, following
Microsoft’s notification identity pattern. Cache the PNG by content hash under
the profile to outlive portable extraction; update only owned `DisplayName` and
`IconUri` values, preserving activation metadata. Registration precedes delivery,
fails back to shortcut branding with diagnostics, and is skipped for development
and isolated profiles. Keep window/taskbar icons, notification body templates,
activation, request identity, read semantics and audio unchanged. The OS remains
authoritative for the final rendered size; actual banner acceptance is separate
from resource/registry verification.

## Consequences

- Current and background completions can notify even during renderer reload or
  loss. Native acknowledgements/failures are logged without notification bodies.
- Native objects remain alive for Action Center activation; clicking waits for
  renderer readiness before selecting the originating session.
- Interactive requests remain actionable when another session is selected.
- The behavior is unit-testable without launching Electron, and old callers
  without a kind fail closed to the task behavior.

## Alternatives considered

- Relax the shared focus gate for all calls: rejected because it would hide
  actionable interactive prompts.
- Add a second native IPC channel: rejected because an explicit kind keeps the
  shared validation and click activation path without duplicating host code.
