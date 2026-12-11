# ADR: Opt-in binary plugin HTTP bodies

- Status: Accepted
- Date: 2026-12-11

## Context

The plugin HTTP broker exposes only string request bodies and UTF-8 response
text. Decoding arbitrary response bytes as UTF-8 irreversibly changes protocols
such as Protobuf. Panel and child-process callers share a JSON-compatible host
API, so returning platform-specific typed arrays would introduce another wire
format and compatibility boundary.

## Decision

Extend the existing broker, not its permissions or transport. `bodyBase64`
accepts canonical standard padded Base64, mutually exclusive with `body`, even
when either is empty. `responseType: "base64"` explicitly selects binary output.
The default remains text. Results retain the required `bodyText` string for
source compatibility; in binary mode it is empty and `bodyBase64` is present,
including for an empty response. Text results do not include `bodyBase64`.

Binary request and response bodies are each capped at 16 MiB of decoded bytes.
Request length is checked before decoding; response chunks are checked before
buffering and encoding. A smaller `maxBytes` further constrains the response;
a larger value cannot raise the binary ceiling. Existing text response limits
and defaults remain unchanged. Invalid types, noncanonical encoding and mixed
request body fields are rejected before transport. No payload is added to audit
records. The panel forwards these fields to the same validation as child calls.

Credential omission, cache bypass, per-hop domain checks, redirect body rules,
credential stripping, deadlines and stream cleanup remain broker-owned.
No platform-specific endpoint, permission grant or credential storage is added.

## Alternatives

- Decode bytes through text: rejected because replacement characters lose data.
- Add direct Node HTTP or a new binary transport: rejected because it duplicates
  proxy, permission and credential policy.
- Return Buffer or typed-array objects across IPC: rejected in favor of an
  explicit portable representation shared by panels and child processes.
- Make `bodyText` optional or remove it: rejected to preserve existing callers.

## Consequences

Base64 adds approximately one third to IPC payload size and needs bounded
allocation. Plugins must encode complete multipart bodies themselves when
needed; the host does not infer content type or construct forms. The limit is
not a file-streaming API. Existing text-only plugins need no changes.

Older hosts ignore these new fields. A plugin using binary mode must require a
compatible host before sending protocol requests and verify that the response
contains a string `bodyBase64`; it must not reinterpret `bodyText` as binary or
silently retry a request through a different endpoint. This additive change
introduces no persistent format or database migration.

## Verification

Policy tests cover arbitrary bytes, empty bodies, canonical input, split UTF-8
compatibility, limits, redirects and deadlines. Runtime integration tests enter
through the panel bridge and an actual child plugin and check metadata-only
auditing. A fresh-profile Electron loopback fixture verifies the production
Chromium transport and ambient-credential isolation without real credentials.
