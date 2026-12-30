# ADR: Persisted remote workspaces and read-only plugin files

- Status: Accepted
- Date: 2026-12-30
- Related: [Remote-host desktop kernel](/adr/0286-remote-host-desktop-kernel),
  [Plugin API](../spec/07-plugins/03-plugin-api.md)

## Context

Workspace API compatibility requires actual remote project metadata rather than
an optional field that can never be populated. An identity guard prevents an old
plugin view from reading a newly selected workspace. Rust owns project
persistence; Desktop already owns paired-host connections.

## Decision

Persist the remote host/root binding with its project group and retain an opaque
`remote-project:` workspace identity. Preserve existing project records and
session associations on upgrade. Use the existing project workflow for creation
and selection. Expose only `{ path, readOnly: true }` in public remote metadata.

`workspacePath` is an optional exact identity guard on plugin list/preview, not a
root selector or a grant. Resolve remote reads through the existing paired host
and the owner-only `workspace/pluginFiles` operation. Node host-runtime enforces
read scope, credential-file denial and canonical containment. Desktop validates
responses and rechecks lifecycle, permissions and binding after asynchronous work.

Remote identities never reach local filesystem APIs. Remote writes, open actions
and terminal working directories remain unsupported. Missing capability,
disconnection, invalid response, cancellation and changed binding fail explicitly.
No renderer extension or second connection/permission system is introduced.

## Consequences

Old plugins keep one-argument calls. Older hosts keep connecting, but reject
unsupported remote file access. Restart restores the persisted binding without
turning it into a local root. The optional project group JSON field requires
no SQL migration. Legacy data, create/select, protocol, permission,
containment and lifecycle tests cover the cross-process user path.
