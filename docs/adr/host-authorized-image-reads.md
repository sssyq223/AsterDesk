# ADR: Host-authorized image reads

- Status: Accepted for implementation
- Date: 2026-12-09

## Context

The runtime's ViewImage implementation read local files itself and enforced a
fixed project/scratch/attachment containment rule. Full access could read an
external file through a shell but ViewImage still rejected that file. Copying
images into scratch added unnecessary files and bypassed the ordinary native
read authorization experience.

## Decision

File-backed ViewImage calls use the existing tools.execute Host boundary.
Host-core owns session/group-root resolution, permission decisions, cancellation,
read admission, security denylist enforcement and bounded file reads. Existing
workspace, session scratch and attachment images remain automatic. External
paths follow the existing Auto/Ask/Accept edits policy, including tool-scoped
session grants. Canonical containment detects directory-link escapes.

The additive tool result contains canonical path, MIME type, byte size and
base64 data. Both the Host reader and runtime model boundary enforce the
PNG/JPEG/WebP/GIF signature contract and the 16 MiB image limit. The runtime
has no fallback local read. Session-owned context-image recovery stays local
and does not grant filesystem access. Plan/Goal tool availability is unchanged.

## Alternatives

Removing runtime containment in Full access would duplicate permission-mode
resolution and leave Ask without a safe authorization path. Adding a separate
authorize-only RPC would split approval from the filesystem operation and
create another capability lifetime to maintain. Reusing tools.execute keeps
the existing Host gate authoritative.

## Consequences

External images no longer require scratch copies. Image bytes traverse the
existing Host proxy once; its bounded payload is larger than a text tool
result. No renderer file-preview roots, plugin contracts, storage format or
protocol version change. Desktop previews still enforce their own containment.
Cancellation drops pending permission and suppresses late image results; a
blocking file read already started retains its read permit until completion.
