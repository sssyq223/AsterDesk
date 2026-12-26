# ADR: Bounded browser interactions and target-local device metrics

- Status: Accepted for implementation
- Date: 2026-11-20
- Related: [ADR 0170](0170-work-panel-browser-as-bundled-plugin.md),
  [ADR 0303](0303-work-panel-views-as-webview.md)

## Context

The bundled browser can read accessibility trees and activate elements, but
agents have to guess which input modes are available and write scripts for
condition waits. Raw CDP intentionally does not expose arbitrary emulation.
Immediate snapshots do not establish that an asynchronous business operation
succeeded. A separate external browser loses the retained session's page state.

## Decision

Add `pi.browser.automation` under the existing `browser.cdp` permission. Its
validated action union covers capabilities, condition waits, hover, named keys,
viewport mouse gestures and device metrics. Keep existing methods and their default behavior compatible.

Use one bounded gesture per automation call instead of exposing a button held
between REPL cells. This keeps pointer feedback and cancellation in the same
activity scope, at the cost of excluding arbitrary multi-button sequences.
The renderer and the OS pointer are not input drivers. The host checks the
current guest and input mode at dispatch and never retries a failed gesture.
The trusted invocation selects the target; payloads cannot select a session.
Keep the raw CDP allowlist closed. The host owns bounded emulation commands,
rollback and cleanup instead of granting general access to Emulation.

Expose those actions on the bundled Browser tool. Snapshots include current
input capabilities. Mutations may request a `waitFor` postcondition. A failed
postcondition reports `actionDispatched:true`; neither the host nor plugin retries
the mutation. Conditions run against the same retained target with a deadline.

Visible AI presence starts with trusted browser work and lasts until its owning
Agent turn ends, not until the individual API call returns. The legacy
`agentConnected` field carries this state without a protocol rename. Keep the
page cursor and badge stable between calls and recoverable script errors. An
operation guard still expires on every return, error or cancellation: retaining
presence never retains permission. Exact-turn end/stop clears presence without
clearing a newer owner; page destruction and host disposal release it as well.
Calls without a trusted turn id keep call-scoped presence. Debugger connectivity,
snapshot handles and viewport are independent. A retained REPL, idle debugger
or ordinary page load alone never creates presence.

Foreground/native-background pointer and keyboard input retain the existing
admission checks. Electron guest focus can disagree with the embedder's active
editor. Check host focus for capability reports and input; do not use raw CDP
as a fallback. In addition to synthetic activation and DOM fill, an eligible
background webview can receive untrusted coordinate gestures scoped to its DOM.
This trades native hover, drag defaults and user activation for preserving the
user's focus. Pin the dispatch route before the first event; never downgrade
and replay a partial gesture. Dedicated hover and raw keyboard stay gated.
Fill validates editable controls and uses native value setters with DOM events.

Viewport emulation is per live debugger target, supports CSS dimensions, DPR,
mobile layout and touch, and has an explicit reset. UA is unchanged: this is not
a complete phone/browser identity emulator. No persisted data migration occurs.
Partial updates restore the previous configuration; controlled detachment clears
emulation before disconnecting. Closing a guest disposes its state.

## Alternatives and consequences

Replacing the automation layer with Playwright would enlarge the change without
removing the Electron webview focus restriction. Opening the whole CDP Emulation
domain would expose unrelated capabilities and lacks bounded validation. Both
are deferred. The additive SDK operation requires a matching host; old plugins
remain compatible. Keyboard actions use the page's existing active element;
fill deliberately does not focus it. Consumers must still verify business results.

Validation covers the runtime/child/service route, cross-session ownership,
timeouts, invalid inputs, failed verification without repeated mutations, actual
Electron pointer/key/DOM effects, mobile metrics/reset and a real embedded webview
with a focused host composer. Packaged-host acceptance remains a separate gate.
