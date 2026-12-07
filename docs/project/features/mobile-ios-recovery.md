# Mobile authorization and iOS recovery

Date: 2026-12-07. Status: implemented; physical iPhone acceptance pending.

## Baseline and scope

The request starts from `v0.18.0`, commit
`824f38705857ba9390007fa15fb8c214e140869d`, also the fetched `origin/main` at
validation time. Branch: `codex/mobile-ios-recovery`. All changes live in the
dedicated `mobile-ios-recovery` worktree. Branch delivery and a local packaged
build support phone acceptance; merging into main and release tagging remain
separate operations.

The reported failure is a served page displaying authorization required in
Safari and the Home Screen context, while scanning into another browser works.
Sending and reply display also lag, and the transcript visibly moves while
streaming. These are separate symptoms; a successful Chromium fixture does not
prove the exact physical-device root cause.

## Confirmed causes and changes

- Generating a fresh invitation revoked every paired device and disconnected
  its socket. Invitation rotation now invalidates invitations only; targeted
  device revocation remains explicit. Concurrent issuance is serialized after
  a regression proved that it otherwise leaves older invitations redeemable.
- Browser contexts cannot be assumed to share cookies. The desktop displays a
  six-digit code for entry inside Safari or the Home Screen app. Pair that
  context once, then retain the existing cookie and fixed address. A cleared,
  expired or explicitly revoked credential still requires deliberate pairing;
  previously revoked credentials are not restored by this change.
- Codes expire within five minutes or at invitation expiry, whichever comes
  first; five incorrect guesses lock the current code. Correct redemption is
  single-use, retains roles and device lifetime, and is rejected for foreign
  Origin/cross-site requests before consuming the code. Codes stay in memory.
  The QR/link bootstrap and public Relay encrypted claim remain available.
- An expired invitation saved in an icon now opens the recovery shell instead
  of returning a plain unauthorized page. This grants no device authorization.
- The HTTP stream adapter returned no send receipt and could indefinitely
  queue behind a stalled POST. It now owns ordered receipts, a ten-second POST
  deadline and cancellation on disposal. Failed/uncertain frames are not
  automatically replayed on a new connection.
- Queued scroll callbacks could move another conversation after switching
  sessions. Session epochs now invalidate that work. Streaming model updates
  remain immediate while React paints are coalesced per animation frame.
  The exact historical desktop layout-cache defect is not asserted here.
- At a short browser viewport, flex shrinking clipped Settings controls. Cards
  now keep their content height and scroll inside Settings. The browser
  regression reproduced a 79px card containing 247px of controls before the fix.

Existing reconnect ownership, draft restoration, retry backoff, authorization
blocking and lifecycle coalescing are retained and exercised. No native iOS app,
Uniapp build, new agent runtime, database migration or RACP RPC method is added.

## Verification

The representative user path runs in
`scripts/e2e-mobile-installed-recovery.mjs` against the real LAN server,
temporary credentials and a fake Agent Host boundary. It covers independent WS
and SSE/POST browser contexts, short-code entry, reload, invitation rotation,
immediate response before provider completion, burst deltas, one submitted row,
unclipped Settings at 390 by 650 CSS pixels, and same-port server restart.

`scripts/e2e-mobile-connection-recovery.mjs --rounds 1` covers ten existing
network/lifecycle scenarios: initial HTTP/WS/network failures, explicit 401,
offline/online with draft preservation, half-open ping timeout, same-address
restart, navigation/input during recovery, overlapping resume events, and
encrypted Relay recovery/revocation. Lifecycle events are synthetic Chromium
events, not physical iOS suspension.

Server tests cover the authorization/revocation distinction and concurrent
code redemption/issuance; controlled-clock unit tests cover code expiry and
guess budgets. Remote-web regressions cover pending-send abort, bounded stalled
POSTs, ordered receipts, session scroll ownership and streaming paint batching.
See [E2E acceptance](../../spec/06-delivery/04-e2e-test-plan.md#e2e-lan-installed-recovery-2026-12-07)
and [security rules](../../spec/05-security/02-remote-control-security.md#35-lan-pairing-lifetime-and-device-lifetime).

Executed on Windows / Node 25.4.0 / pnpm 11.18.0:

- Remote-web: 26 files, 324 tests passed. i18n: 25 tests passed.
- LAN server, mobile recovery, pairing-code and remote-event bridge: 26 tests
  passed using the isolated Node test environment.
- Desktop build, desktop/shared/remote-web typechecks, repository lint, docs
  locale/link checks and `git diff --check` passed. The build retains existing
  large-chunk/CSS warnings; docs retain existing ADR-format notes.
- Installed-browser recovery: WS and SSE/POST paths passed, including automatic
  reconnect and reload after the same-port listener restart. Source HEAD and
  base were both `824f38705857ba9390007fa15fb8c214e140869d`; dirty state was
  recorded as true. Served HTML SHA-256:
  `a7175eba7359e683a5a6fa804d838f494b82f2180b4e67e495d08c688c01367e`.
- Lifecycle/recovery browser suite: 10 scenarios passed, no cleanup errors.
  The bundle hash was
  `a31ddc20a88eb1cb822f3bbd3ee69db2d6424311a9ad8492849abd8b0e4175ba`.
- The in-app browser was manually used to enter a short code, send a fixture
  prompt, observe its reply and reload without pairing again. All data/model
  responses were isolated fixture data.
- Rust tests were not run because Rust code/persistence did not change.
  Packaged Electron and physical iPhone acceptance were not run; no
  `verify:ui:*` command or user desktop/provider instance was used.

## Physical iPhone acceptance still required

### Follow-up: browser handoff and card density (2026-12-07)

The user confirmed that entering a short code in Safari works and reopening
Safari reconnects automatically without pairing again. Home Screen access also
reconnects automatically. The remaining report concerns scanner-to-Safari menu
handoff: the scanner removes the bootstrap invitation after connecting, while
Safari has independent cookies. This is distinct from lost persisted device
authorization. A browser fixture now covers the cleaned-link handoff, deliberate
code recovery, reload, invitation rotation and listener restart. Native iOS menu
handoff is not established by Chromium emulation.

The desktop invitation card shares a compact LAN/Relay layout: a 180px QR,
adjacent details, wrapping lifetime metadata and an ellipsized link with full
copying. Narrow content wraps vertically. Browser regression first measured
the former wide card at about 458px tall, then measured 210px at 1100/760px
viewport widths and passed the compact-height and
no-clipping checks across four widths, two languages and two themes. No device
token is placed in a URL.

### Scanner transfer implementation (2026-12-07)

The follow-up replaces the scanner's reusable invitation URL with a random
two-minute, one-use `handoff` alias. Safari receives that URL, pairs through the
original invitation checks and cleans its URL after connecting. No extra click
or code entry is required within the transfer window. Each browser still owns
its own cookie. Registry entries contain only invitation hashes, are capped by
parent expiry, and are discarded on rotation or shutdown. See ADR 0300 and
security section 3.5 for the bearer-link trade-off and restrictions.

The failing server baseline lacked any transfer in the scanner response. The
new integration regression covers one winner under concurrent guest requests,
viewer-role/device-expiry inheritance, scanner reload without consuming the
transfer, recipient reload, invalid URLs and invitation rotation. Controlled
clock tests cover the two-minute deadline, shorter invitation deadlines,
single-use semantics and the 128-entry cap. Remote-web tests cover cleanup and
stale timer ownership. The full browser path passed automatic transfer to an
independent context, replay rejection, recipient reload, rotation and same-port
restart. Native iOS menu behavior still requires a packaged physical-device run.

### Message submission latency follow-up (2026-12-07)

The user confirmed the packaged scanner-to-Safari handoff works. They then
reported delay both before their own message appears and before a desktop reply
is visible on the phone. Two local causes were reproduced with isolated data:

- First-send local echo waited for session creation, snapshot attachment and
  subscription. A regression holding Host creation failed to find any local
  user row. The same message identity is now previewed before that await and
  retained through attachment; normal admission still waits for a ready session.
  Creation failure retains the draft, and navigation invalidates stale setup.
- Each transcript render constructed multiple Intl formatters for every visible
  message, and Send performed two full synchronous renders before dispatch.
  Formatter instances are now shared, with relative-day labels calculated using
  the current day. One render remains for optimistic state, and the request is
  dispatched before layout. No uncertain request is automatically replayed.

In an isolated Chromium run with 80 message rows and 4x CPU throttling, baseline
render samples were 117–144ms. After reuse, an isolated run measured 15–27ms.
Concurrent builds/tests affect these timings; they are not iPhone benchmarks.
The latency script records both WS and SSE/POST, delayed creation, one user row,
failed-creation draft recovery and navigation ownership. Physical-device send
and first-response latency still need acceptance; other iOS/network causes are
not ruled out by these results.

### Device acceptance checklist

1. Open the fixed desktop address inside Safari; enter the desktop code if
   needed. Install/open the Home Screen entry and pair there if its storage is
   independent. Reopening an authorized context must not require scanning.
2. Generate another invitation, reload each paired context, then restart the
   desktop. Verify the address and authorization remain usable.
3. Submit a prompt and observe the first reply while the desktop is still
   working. Verify continuous text, one user row and stable reading position.
4. Switch conversations during output, scroll back into history, and type a
   draft. Background/foreground, lock/unlock, change network, and return. Verify
   recovery preserves navigation/draft and does not duplicate the submission.
5. Open Settings with Safari toolbars visible and keyboard open/closed; every
   control must be reachable by scrolling. Repeat in Home Screen mode.
6. Explicitly revoke one device. It must stop receiving events and require
   pairing; another authorized context must continue working.

Record iOS version, browser context and exact build revision. Packaged Desktop
and physical iPhone checks are not claimed by the isolated browser runs.
