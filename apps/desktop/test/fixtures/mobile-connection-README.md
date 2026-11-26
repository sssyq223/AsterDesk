# Isolated mobile connection recovery regression

Run from the repository root with installed workspace dependencies and built
shared/chat-ui/sidebar assets:

```powershell
node scripts/e2e-mobile-connection-recovery.mjs
node scripts/e2e-mobile-connection-recovery.mjs --rounds 3
node scripts/e2e-mobile-connection-recovery.mjs --rounds 1 --scenario half-open-ping-timeout
```

The default compiles `packages/remote-web/tsconfig.json` into the actual `dist`
(without modifying sources), imports `dist/mobile-client.js`, and calls its
`mobileClientHtml`. `--no-build` deliberately tests existing dist instead and is
recorded in the report. `--edge <executable>` selects a local Edge installation.
There are no downloads or package installations. The runner prints revision,
base revision, branch, bundle SHA-256, per-stage timings and redacted JSON.
A complete `report.json` is retained under a new `mobile-connection-*` directory
in `PI_SCRATCH_DIR` (or the OS temporary directory). Drafts are logged by length,
not content; no cookies or credentials are collected.

## Isolation and scope

- A new Edge user-data directory and a new browser context per scenario are
  created. No existing browser/desktop instance is attached to or stopped.
- The in-process HTTP/WebSocket fixture binds only `127.0.0.1` on an ephemeral
  port. The restart case closes and reopens that exact listener address.
- RACP responses, session history and admitted prompts exist only in memory.
  No Rust host, Electron, user settings, database, filesystem RPC, model
  provider, real pairing service or production server is involved. Relay uses
  one deterministic fixture-only AES-256-GCM key, never a production credential.
- Page contexts, HTTP/WebSocket servers and the owned Edge process are closed
  in cleanup; the isolated profile is removed. A PID-scoped process-tree kill
  is a fallback only for the Edge instance launched by this invocation.
- LAN is a transport mock, not proof of real cookie authorization or TLS
  policy. Relay exercises the real relay-mode client and encrypted frame
  format over loopback; it is not a production Relay service/security audit.
- Network offline emulation and synthetic `online`, `pageshow`, and
  `visibilitychange` events run in Chromium. They do not prove iOS/WebKit
  suspension, native backgrounding, radio switching or captive portal behavior.

## Contracts and assertions

Ten scenarios run in each round (three rounds by default): initial auth 503,
initial WebSocket 503 after auth succeeds, initial authentication network error
with manual retry, explicit 401, offline/online, unanswered RACP ping, actual
same-address listener restart, user editing/navigating while recovery attach
is held, reload with overlapping lifecycle events, and encrypted Relay recovery
plus revocation.

`GET /v1/device-session` returns `200 {authenticated:true}`, or
`401 {code:"DEVICE_AUTH_REQUIRED"}`, or 503; the network case destroys only
that fixture HTTP socket. A 401 must block automatic retries; a transient
failure must not display a pairing-required state or open the pairing dialog.
The half-open case leaves the WebSocket open but withholds its RACP ping reply;
only the client can discover and close it. Server records prove a ping was sent.

The Relay case uses `mobileClientHtml({mode:"relay"})` and a fixture-local
stored pair key. The loopback WebSocket sends `peer.online`, then decrypts and
authenticates each client `asterdesk.e2ee.v1` AES-GCM envelope; RACP responses
are independently encrypted with fresh 12-byte IVs. The test proves
`connection/initialize` follows `peer.online`, no device-session GET occurs,
and both initialization and initialization notification are encrypted. An
abrupt transport drop must reconnect and initialize again. Finally the fixture
sends `pair.revoked` and a WebSocket close status 1008; the browser enters
reauthentication-required state, closes its socket, and issues no further
upgrade or device-session request during the assertion window.

Assertions primarily use `#settingsState`, `#settingsRetry`, the pairing dialog,
real clickable navigation/session rows and the composer. Lexical `connect`,
`resumeMobileConnection` and `connectionControl` are read through CDP global
scope for diagnostics, never replaced or invoked to fake a recovery. No test
requires the internal shape or timing of the recovery implementation. The
visible connected state must mean the handshake/catalog/subscriptions are ready.

At each settled recovery the fixture requires exactly one live socket, exactly
one host subscription and (when selected) one session subscription. Brief
subscription replacement overlap is allowed, leaked or missing subscriptions
are not. Exactly one `turn/start` may cross the transport for the single user
submission; idempotency does not excuse duplicate sends. There must be no
uncaught page exception or unsupported fixture RPC. A late snapshot must not
steal Settings navigation or overwrite input entered while it was pending.

The mock supplies the existing `session/list` sidebar snapshot contract,
`connection/initialize`, host/session subscriptions, session attach/history,
appearance/project/model catalogs, ping and turn admission. Unknown RPCs fail
and are retained in `violations`; add only genuine external-boundary responses
when the public client contract changes. Do not weaken DOM, duplication or
pairing assertions to accommodate incomplete recovery implementations.