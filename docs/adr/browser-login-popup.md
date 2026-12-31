# ADR: Keep a restricted sign-in popup with its Browser tab

- Status: Accepted
- Date: 2026-12-31
- Related: [ADR 0168](0168-main-owned-open-external-allowlist.md),
  [ADR 0170](0170-work-panel-browser-as-bundled-plugin.md)

## Context

Some OAuth flows open a child window that reports completion to its opener
and closes itself. Sending the URL to the system browser loses that relationship
and uses a different browser session. Allowing arbitrary popups would let
untrusted pages create windows even when the user is working elsewhere.

## Decision

Main makes a narrow exception to D100 for both webview and native guests.
Genuine input on a visible, active HTTP(S) page grants that document one
`new-window` request with explicit `features` within five seconds. The shape
of the request signals popup intent, not a trusted identity provider.
Ordinary external links still follow ADR 0168.

Allow one HTTP(S) child at a time. Keep the Browser partition, `window.opener`
and normal web messaging and close behavior. Enforce sandboxing and context
isolation without Node, plugin or host privileges. Deny nested windows and
unsafe navigation, including redirects. Hiding the Browser, switching tabs,
cross-document navigation of the opener or its destruction closes the child
and invalidates any outstanding grant.

## Consequences

The site can complete a popup flow without a host callback or new SDK access.
Users must keep the original tab visible. Providers can still reject embedded
sign-in. The grant and child are transient; no data migration is needed.
