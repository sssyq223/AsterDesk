# ADR 0300: Bundled LAN browser companion preview

- Status: Accepted
- Date: 2026-09-29
- Decision: The desktop starts a paired LAN browser companion by default for
  trusted-network use; deployments may disable it explicitly.

## Context

AsterDesk already has the Agent Host and RACP WebSocket contract, but the
desktop only uses that contract as a client for SSH-paired hosts. A phone
needs a small client that can inspect sessions, follow events, and submit
turns without a second agent protocol. EnsoCode's useful interaction pattern
is a mobile companion with a session drawer, timeline, and bottom composer;
its relay and protocol are outside AsterDesk's scope.

## Decision

Electron Main remains the Host and reuses the existing `AgentHost`, RACP
operation catalog, event cursor, queue, approval, and permission semantics. A
same-origin mobile page is served by the desktop when it starts;
`ASTERDESK_LAN_REMOTE=0` disables it. The page pairs once with a Host-issued reusable
pairing invite through `POST /pair`; Settings can choose separate QR and device
lifetimes, including 7-day or permanent personal access and short-lived shares.
The QR may encode the invite URL, but the resulting device token is stored in an
`HttpOnly` cookie and is never placed in a URL. Manual pairing uses
`SameSite=Strict`; direct invitation navigation and authorized page resume use
`SameSite=Lax` for top-level browser entry. The RACP-WS
upgrade accepts that cookie and keeps the normal `connection/initialize`
handshake.

The preview binds to the configured LAN address and uses plain HTTP/WS only
with explicit non-loopback and insecure-binding opt-ins inside the dedicated
server bootstrap. It is for a trusted LAN
development run; production exposure still requires TLS/WSS, origin policy,
and the security gates in the remote-control security specification. There is
no relay, Gateway, cloud account, or EnsoCode protocol dependency.

### Mobile recovery amendment (2026-12-07)

Invitation rotation revokes previous invitations, preserving devices and their
connections. Device revocation remains an explicit Settings action. Otherwise
opening Settings and generating another QR can strand an installed companion.
Concurrent invitation issuance is serialized so only the final invitation stays
active. Existing device cookies and saved listener ports remain compatible.

Safari, scanner browsers, and Home Screen apps cannot be assumed to share
storage. The alternative to requiring a camera in every context is a temporary
six-digit alias for the current invitation, entered inside that context. It is
held only in memory, lasts at most five minutes, permits five incorrect guesses,
and is consumed synchronously on its first correct redemption. A shorter
invitation lifetime still wins. The normal role, device lifetime, cookie and
revocation checks apply after redemption; the alias adds no RACP capability.
The small guessing budget trades recovery convenience for a bounded bootstrap
window on the existing trusted-LAN surface. New invitations reset the budget;
code failure never revokes an already paired device. Public Relay does not
accept these codes and retains its encrypted claim flow.

An expired saved invitation URL still serves the recovery shell without
granting access. The same-origin HTTP stream fallback owns ordered POST
receipts, a ten-second POST deadline and cancellation when disposed. Uncertain
sends and queued frames are never replayed on a replacement stream. Streaming
state is applied immediately but painted at most once per animation frame;
scroll work from a previous conversation cannot reposition the next one.

### Scanner handoff amendment (2026-12-07)

Physical-device feedback confirmed that Safari and Home Screen pairing persist,
but a scanner's Open in Safari menu transfers the cleaned URL without the
scanner's cookie. Short-code recovery works but does not complete this QR path.
Keeping a permanent invitation in the connected page URL would retain excessive
bootstrap authority; adding a confirmation page would add a click to every scan.

Instead, QR bootstrap replaces the reusable invitation with a random one-use
transfer referencing its hash. It expires within two minutes, is bounded by the
original invitation, and goes through the same pairing/revocation checks. The
destination gets its own HttpOnly cookie and no further transfer. Existing
authorized contexts do not consume it. The registry is bounded, memory-only and
owned by the LAN listener; rotation and shutdown clear it. HTML disables caching
and referrer forwarding. Suspended client cleanup cannot extend server expiry.
The trade-off is a brief bearer bootstrap in the scanner's address bar; it
cannot extend invitation validity or roles. Public Relay remains unchanged.

## Consequences

- Existing local IPC and SSH remote hosts are unchanged; desktop startup now
  also opens the authenticated LAN companion listener unless explicitly disabled.
- Pairing credentials and the stable LAN Host identity are persisted under
  `<dataDir>/lan-remote/`; only token hashes are written to disk.
- The phone surface presents the Host project catalog as a collapsed accordion:
  tapping a project reveals its sessions, and tapping a session enters it. It
  can also create a session under a selected project. Project and session rows
  reveal a full-height delete action on a deliberate horizontal left swipe;
  vertical movement remains drawer scrolling, only one row stays open, and the
  destructive action requires a confirmation. Project removal deletes the Host
  record and its associated sessions but never the workspace directory. Its timeline groups each
  user request with the assistant, tool, and process rows that follow, retains
  a live turn clock, omits internal system/instruction rows, and renders common
  Markdown blocks and inline formatting through the shared `@asterdesk/chat-ui`
  React Markdown/GFM renderer without accepting raw HTML. Transcript geometry,
  prose styles, and reading rhythm are shared with the desktop; remote tokens,
  attachment loading, navigation, and transport remain host adapters. The bottom
  composer exposes the Host's non-secret model catalog, thinking level,
  durable permission mode, latest-request context occupancy, manual context
  compaction, and authenticated attachment upload. Attachment bytes are bound
  to the paired device and session, checked against the reserved size and
  SHA-256, and materialized only in session scratch before `turn/start`
  receives the opaque attachment id. Queued prompt submission, reconnect
  handling, and basic approval/input prompts continue to use RACP; richer
  browser dialogs can replace the current prompts without changing the
  protocol.
- Running the preview on an untrusted network is unsafe until TLS/WSS is
  configured; set `ASTERDESK_LAN_REMOTE=0` outside a trusted LAN.
