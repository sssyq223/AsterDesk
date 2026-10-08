# ADR 0302: Cloudflare Durable Object as an opaque E2EE relay

- **Status:** Accepted
- **Date:** 2026-10-06
- **Amends:** ADR 0285, ADR 0300, D375

## Context

The LAN browser preview cannot cross ordinary home NAT or CGNAT without an
inbound port. Exposing Electron Main, host-core, or a home router port would
turn a convenience feature into a public attack surface. The broader Gateway
design also includes multi-tenant identity, host discovery, audit, and
attachment buffering that are unnecessary for a single-user MVP.

## Decision

AsterDesk adds an optional, user-hosted Cloudflare Worker with one Durable
Object per pairing. The desktop and phone both initiate outbound TLS/WebSocket
connections. The relay stores only expiring pairing and route metadata and
forwards opaque frames between one Host and one browser.

Pairing uses ephemeral P-256 ECDH and HKDF-SHA-256. The resulting 256-bit key
encrypts every RACP JSON frame with AES-256-GCM and a fresh 96-bit nonce. The
QR fragment contains only the pair id and Host public key, so it is not sent in
the HTTP request. Host and browser transport credentials are separate: the
Host token is encrypted at rest with Electron `safeStorage`; the browser token
is an `HttpOnly; Secure; SameSite=Strict` cookie. Neither token appears in a
URL. The Worker never receives the content key.

The MVP reuses `RACP-WS` inside the encrypted envelope, admits one Host and one
browser per pair, caps frames at 1 MiB, rate-limits pairing creation per source
address, and deletes abandoned pairing state with a Durable Object alarm. It
omits attachments. LAN behavior and the future full Gateway contract remain
available independently.

The desktop treats Relay presence frames as transport metadata rather than
encrypted RACP content. It reports Worker reachability, the Host WebSocket, and
the browser peer separately. A manual diagnostic performs the same `/health`
probe used when applying a Relay URL and emits a copyable, credential-free
snapshot. The Host reconnects a paired route with bounded exponential backoff
(1, 2, 4, 8, 16, then 30 seconds) and periodically probes Worker health. A
reconnect creates a fresh transport over the existing pair and never starts or
replays a turn by itself.

## Consequences

- A home desktop needs no public listener or router configuration.
- Cloudflare can observe timing, byte counts, IP addresses, and pair ids, but
  not RACP content or provider credentials.
- Losing browser storage or the desktop OS keychain requires pairing again.
- Public access depends on the user's Worker deployment and Cloudflare service.
- Multi-user accounts, push notifications, attachments, and relay-side history
  remain outside this MVP.

## Verification

- Unit tests prove both peers derive the same key and authenticate encrypted
  frames.
- Worker tests cover single-use pairing, expiry, and constant-time token checks.
- Local and production Wrangler smoke tests cover request, claim, both
  WebSocket roles, opaque forwarding, and revocation.
- The desktop settings surface configures the Relay URL and creates a QR code.
- Desktop tests classify Relay presence frames, pin the reconnect backoff, and
  verify that diagnostics stay free of tokens and content keys.
