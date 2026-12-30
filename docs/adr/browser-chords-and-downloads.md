# ADR: Keep keyboard chords and download observation in the retained browser

- Status: Recorded implementation decision, original approval status unstated

## Context

Switching browsers loses the selected session and page. A raw keyboard stream
could leave keys held between agent calls. Allowing plugins to prescribe a save
path would extend filesystem authority beyond browser interaction.

## Decision

Extend [bounded automation](browser-bounded-automation.md) under the existing
browser.cdp grant. Keep modifiers local to paired key events. Observe the
download from a snapshot link through Electron on the initiating guest and
match its original URL. Keep the native save dialog and expose progress and
the final user-selected path only to the owning conversation and guest.
Keep the raw CDP allowlist and Plan/Goal restrictions unchanged.

## Consequences

Existing calls remain valid and there is no persisted migration. A background
webview still cannot take keyboard focus. Script-generated exports without a
stable link cannot be attributed safely. Tracking ends with the guest.
Playwright remains appropriate for test isolation and interception.
