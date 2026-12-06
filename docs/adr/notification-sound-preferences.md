# ADR: Profile-local notification sound preferences

- Status: Accepted
- Date: 2026-12-06
- Related: ADR 0187; E2E-NOTIFICATIONS-sound-preferences

## Context

The existing notification delivery requests the OS sound. Users need an
AsterDesk-specific sound, including when Windows notification sounds are
disabled, and an explicit None choice. Playback must survive hiding or
reloading the conversation renderer without duplicating a native sound.

## Decision

Settings has a searchable Notifications destination in Preferences. Its sound
selector offers Follow system (the backward-compatible default), Custom audio,
and None. Custom audio uses a native picker and supports preview. The optional
`AppSettings.notificationSound` value uses the existing host-owned settings KV
extension. No database schema or host protocol version changes are required.

Electron Main imports only a picker-selected MP3/WAV/OGG, up to 5 MiB, into
`<dataDir>/notification-sounds/<sha256>.<extension>`. Settings contain the asset
ID and display name, never the source path or audio bytes. Imports validate
format signatures and playback verifies the content hash and profile directory.
Missing/corrupt files remain silent and generate body-free diagnostics;
preview/import/save failures are visible in Settings. No fallback system beep
is introduced for a failed custom sound or unavailable settings.

Native task, interactive, and permission-gated plugin notifications share the
sound service. System mode keeps `silent: false`; None and custom use
`silent: true`. Custom playback starts once on a native show acknowledgement;
failed/unconfirmed notices and late acknowledgements do not play. The existing
native ID fence and all plugin permission checks remain in place. History is
never replayed at startup.
When integrated with request retirement, asynchronous settings/media reads also
recheck the interactive request's live eligibility before constructing a banner
or starting audio. Resolving/viewing the request cannot leave a delayed chime.

A short-lived hidden sandboxed BrowserWindow performs local decoding. It has no
preload or Node integration, an in-memory session, denied permissions/popups/
navigation, and a CSP permitting only data-URL media. Main owns cleanup on
completion, error, replacement, settings change, preview cancellation, timeout,
and shutdown. Preview cancellation cannot stop a newer automatic notification.
Only one sound plays at a time, capped at ten seconds. Main-window
sender checks protect the additive choose/preview/stop IPC channels; callers
cannot supply arbitrary source paths. The host persists preferences, while
Main owns the native picker, local assets and media device side effect.

## Consequences

- Existing profiles continue using system notification sounds.
- Custom audio is independent of the OS notification sound and Do Not Disturb
  policy; system/app volume and output-device mute still apply. The UI explains
  the independent sound behavior. None affects audio only, not banners, inbox
  records, unread state, activation, or plugin permission.
- Imported assets survive deletion/moving of the original and app restarts.
  They stay local to the profile; asset IDs alone cannot transfer audio to a
  different machine. Old imports remain available in the profile, with no
  automatic deletion or migration of user data.
- Validation uses real file import tests, renderer interaction through the
  preload boundary, and isolated Electron decoding/lifecycle checks. Hardware
  audibility and Windows notification policy remain manual acceptance.

## Alternatives

- Toast custom-audio metadata: does not meet independent application playback.
- Chat-renderer audio: would depend on the window/renderer lifecycle.
- An external media process per notification: adds a platform-specific process
  lifecycle and extra dependencies for functionality Chromium already provides.
