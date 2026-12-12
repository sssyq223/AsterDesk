# ADR: User-owned browser tab audio control

- Status: Accepted
- Date: 2026-12-12
- Related: [ADR 0170](0170-work-panel-browser-as-bundled-plugin.md),
  [ADR 0303](0303-work-panel-views-as-webview.md)

## Context

The browser toolbar needs a user mute control for the visible page. The public
browser automation API uses a trusted agent session and cannot safely infer an
agent target from arbitrary chrome payloads. Audio preference belongs to the
tab and must survive guest replacement without creating a persisted schema.

## Decision

Keep audio state in the existing Main-owned BrowserPane entry. Apply it through
Electron WebContents on both supported surface backends, restoring it before a
replacement guest loads. Publish optional state fields for older consumers.
Closing or evicting the tab removes the state with its existing owner.

Add a private panel bridge operation for `pi.browser`. The runtime requires its
existing browser permission and Electron-derived main-frame provenance. A narrow
control checks the visible PluginViewHost sender before BrowserHost compares
exact current session/tab identifiers. Payloads never establish sender identity.
This is a narrowly scoped user chrome control; existing SDK automation remains
public and unchanged. This amends ADR 0170's blanket public-channel statement
only for the new user control, like the existing private browser history UI.

## Alternatives

Adding mute to the public automation API would grant agents an unrequested user
audio preference and require broader target contracts. Toggling audio inside the
plugin page would affect the wrong WebContents. A singleton mute flag would
change unrelated tabs. Keeping the entry-owned flag avoids all three issues.

## Consequences

Mute is intentionally not durable across eviction or app restart. Existing
plugins remain compatible because all new BrowserState properties are optional.
The private bridge requires tests for actual IPC provenance and guest lifecycle.
