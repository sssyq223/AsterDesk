# ADR: Plugin session follow and expert SDK compatibility

- Status: Accepted
- Date: 2026-12-31

## Context

Upstream plugins expect active-session snapshots/events and expert helper names.
AsterDesk owns selection in Electron and expert state/authorization in Rust;
copying unrestricted broadcasts would bypass local grants and guest identity.

## Decision

Extend getActive with projectPath and activeTurn, retaining modelKey, and expose
session:activated for authorized local selection and turn changes. Resolve paths
from Host summaries and turns from the existing lifecycle. Preserve stale-read
identity checks independently of payload deduplication. Require session.read.all
and project scope; guests also retain view/artifact grants, main-frame and live
ownership checks. Standalone panels may access snapshots, not artifacts.

Add defineExpert and compatibility types/direct context fields to the existing
isolated expert channel. Merge state.list keys from persisted and pending state.
Read only declared local workspace files, protect the application data directory,
refuse links/traversal/oversized files and revalidate authorization after I/O.
Keep legacy binding/auto APIs and isolation. Do not add a second runtime,
OS sandbox claim, renderer.extension, context strategy, OAuth or schema migration.

## Accepted extension: logical files and tool results (2027-01-01)

Expose `ctx.state.readFile`, `writeFile` and `deleteFile` through the existing
expert state channel and Rust-owned `session_expert_files` table. Reuse exact
session/plugin/expert/version authorization, name validation, quotas, the KV
operation queue and explicit Host acknowledgements; `flush` includes queued file
mutations. Keep files separate from KV and workspace paths. Missing files return
`undefined`, missing KV keys remain `null`, and empty files remain present. This
is an additive SDK extension with no schema migration or new storage owner.

Allow private JavaScript handlers to return `unknown` or `Promise<unknown>` and
normalize inside the expert process: preserve strings, extract nonempty text
blocks from object `content` arrays using `String(text ?? '')` and newline joins,
or fall back to `JSON.stringify(value ?? null, null, 2)`. Reject top-level
functions/symbols and serialization failures; preserve errors and cancellation.
Prefer this adapter over widening the runtime protocol: the existing `{ text }`
result and 1 MiB UTF-8 output budget remain unchanged. Existing string handlers
and persisted state stay compatible; this adds neither workspace writes nor a
structured-result transport.

## Consequences

Existing plugins remain compatible. Late subscribers initialize with getActive;
remote and SideAsk selections are excluded. Cancellation still prioritizes hard
termination, so AbortSignal delivery is best effort. Validation covers plugin
and expert child processes, guest ownership, stale authorization and file edges.
