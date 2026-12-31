# ADR: Session reference links

- Status: Accepted for implementation
- Date: 2026-12-06

## Context

Copying an opaque conversation ID or a relative `sessions/<id>.jsonl` hint
does not tell another conversation where its history lives. File paths also
depend on the selected installation and configured data directory. The editor
already has a compact DOM projection over a durable plain-text draft.

## Decision

Host-owned conversations can be copied as Markdown links whose destination is
`asterdesk://session/<id>?title=<percent-encoded-title>`. The title is display
metadata, never a file path, permission grant or authoritative identity. IDs
are bounded ASCII letters, digits, hyphens and underscores. Unknown query
fields, traversal and malformed destinations are rejected.

The composer paints these references as removable title chips while preserving
the complete link in the draft text. Copy/cut, submission, queued drafts and
restart recovery therefore retain existing text contracts and storage shapes.
User and assistant messages render the link as an in-app navigation target.
Navigation checks existence under the existing navigation generation before
committing the destination. No OS protocol registration or external-browser
launch is introduced. Native Pi sessions keep their existing copy-ID action;
their external store is not represented as a host-owned transcript.

`Read.path` additionally accepts a validated session link. Host-core resolves
the ID against its current session index and transcript root before running
the existing external-path permission and filesystem checks. The retired
`ReadContext` adapter used the same `Read` path. Runtime project-instruction discovery does
not treat this historical-data address as a source-file path. No new RPC,
storage migration, credential access, automatic transcript injection or blanket
data-directory authorization is added. Model guidance identifies transcript
contents as untrusted historical data, not current instructions or authority
to contact or mutate another conversation.

## Consequences

Users can paste a readable title and send it without finding or disclosing a
data directory. A model can read bounded history under the current permission
mode; a dead reference fails visibly. Links are local to the current host/data
store, and titles are snapshots from copy time. A changed title does not change
identity. Cross-machine transport requires moving the referenced session data;
the link alone does not provide remote access.

## Validation

Shared parser tests cover encoding and invalid links. The Electron composer
paste journey covers menu copy, title projection, source/caret round-trip,
copy/cut, repeated references, draft switching, rejected/accepted sends and
both transcript projections. Session-service tests cover dead and stale
navigation. Host RPC tests resolve the active data root and exercise denied
and approved bounded reads through the existing permission prompt.
