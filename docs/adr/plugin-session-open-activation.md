# ADR: Trusted Plugin Session Opens Can Activate the Main Window

- Status: Accepted
- Date: 2027-01-01

## Context

The SDK declares `sessionOpenActivatesWindow`, but the host previously emitted
only a session navigation event. A plugin panel can live outside the main
window, leaving an explicit open action invisible to its user. Conversely,
background plugins, agent tools and external MCP clients must not steal focus.
The existing `desktop.control` and native-consent boundaries remain in force.

## Decision

Track trusted DOM interaction in the isolated plugin-panel preload, separately
from the plugin's bridge payload. Main retains sender and frame validation.
Carry interaction provenance through the existing panel/process bridge with
short-lived, host-issued, plugin-instance-bound metadata. Never infer provenance
from plugin arguments, operation names alone, or an agent tool invocation.

Only a successful plugin-origin `session/open` with a resolved nonempty session
identifier and valid interaction provenance may reveal the main window. Reveal
precedes the existing navigation event. Log a reveal failure and still deliver
navigation. Other operations and sources retain their existing focus-neutral
behavior. Advertise the capability only alongside this implementation.

The model-context SDK change merely admits synchronous returns already awaited
by the runtime. It introduces no additional hook, data access or permission.

## Alternatives

- Always reveal after `session/open`: simple, but permits background focus theft.
- Let plugins pass `userGesture` inside operation arguments: spoofable and not
  tied to host-observed interaction.
- Require a new focus permission or desktop operation: duplicates navigation
  intent and fragments the existing capability contract.

## Consequences

Existing plugins and persisted data remain compatible; no database migration
is required. Plugins should invoke the bridge during the user interaction;
background work does not gain an enduring focus entitlement. Gesture provenance
is not a substitute for permission checks or native confirmation. Tests must
cover sender isolation, stale provenance, tool/background neutrality, successful
open ordering, and navigation delivery after reveal failure.
