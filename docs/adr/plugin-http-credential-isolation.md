# ADR: Plugin HTTP credential isolation

- Status: Accepted
- Date: 2026-12-11

## Context

Electron routes global fetch through Chromium so provider and plugin requests
honor the configured proxy. Its default session can replace an explicitly
supplied Cookie header with a same-name session cookie. Consequently a plugin
can receive an anonymous response despite supplying its own account credentials,
or accidentally borrow the host's browser identity. A real Electron 43.6.0
loopback fixture reproduces the former behavior without user credentials.

The existing plugin SDK did not expose redirect or response-size controls. The
host followed redirects itself, retained credential headers across origins, and
buffered responses before returning them. A service-level fetch override could
also bypass the redirect and egress policy.

## Decision

Extract one plugin HTTP broker policy from the runtime registration module.
Every plugin request uses Fetch credential omission and no-store cache mode.
Explicit Cookie and Authorization remain supported, but ambient session cookies,
HTTP authentication and client certificates are not part of plugin authority.
The existing Chromium proxy and permission/domain checks remain in force.

The broker owns all redirect hops, forbids HTTPS downgrade and embedded URL
credentials, and removes credential headers permanently after an origin change.
The SDK adds optional follow/manual/error redirect policy, an optional streamed
byte limit, and an effective final URL. Existing follow behavior remains the
default. A positive response limit is enforced while reading the decoded stream,
not after allocating the entire body. The deadline covers transport and reading.

A host-injected transport now accepts one URL and Fetch RequestInit and returns
a Response for exactly one hop; it is not a replacement for broker policy. No
production override exists in the current tree. Tests cover both runtime entry
paths and the standalone policy; a separate fresh-profile Electron fixture
verifies actual Chromium cookie semantics and the old-path negative control.

## Alternatives

- Change global fetch defaults: rejected because provider/browser traffic has
  different credential requirements and is outside this repair.
- Let plugins select include/same-origin credentials: rejected because domain
  access does not authorize borrowing the host's identity.
- Use Node HTTP or external curl: rejected because it bypasses the configured
  Chromium proxy and creates a second security/transport boundary.
- Fix only the Companion Orb plugin: rejected because the SDK could neither
  disable ambient credentials nor enforce its desired redirect policy.

## Consequences

Plugins relying on implicit browser authentication must supply separately
approved credentials. Explicit-credential plugins no longer risk silent cookie
replacement. Cross-origin redirects no longer receive the original credentials;
plugins needing authentication at another origin must issue a separately
approved request. Invalid timeouts, limits and redirect values fail before I/O.

The maxBytes limit is opt-in for compatibility; existing calls remain unbounded
unless they provide it. This is not a secure credential-storage or browser-login
handoff feature. No real platform login is asserted by the isolated fixtures.
