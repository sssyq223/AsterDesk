# ADR: Persisted remote workspaces and read-only plugin files

- Status: Accepted
- Date: 2026-12-30
- Related: [Remote-host desktop kernel](0286-remote-host-desktop-kernel.md),
  [Plugin API](../spec/07-plugins/03-plugin-api.md)

## Context

Workspace API compatibility requires actual remote project metadata, not an
optional field that can never be populated. Filesystem listing and preview also
need an identity guard so an old view cannot accidentally read a new workspace.
Desktop already owns paired-host connections; Rust owns project persistence.

## Decision

Persist a remote host/root binding with the project group and use an opaque
`remote-project:` identity wherever a workspace identity is required. Preserve
existing local project records and session associations. The binding is an
optional field in the existing project group JSON; no SQL migration is needed.
Expose creation and selection through the existing project workflow.

Keep `workspacePath` an optional exact identity guard on plugin list/preview,
never a root selector or authorization mechanism. Expose the bound remote path
as `workspace.get().remote` with `readOnly: true`.

Use the existing paired RACP connection and an explicit optional plugin-files
capability. The remote Node host performs only bounded listing and classified
preview. It applies canonical containment, protected-file denial and plugin
scopes to both requested and resolved paths. Desktop validates the response and
rechecks workspace identity, plugin lifetime and authorization after awaits.
Other plugin filesystem operations reject remote identities before local I/O.
Missing capabilities and connection failures remain explicit errors.

## Alternatives

- Type-only compatibility was rejected because it would expose unreachable
  metadata and leave remote listing without a working path.
- Treating remote identities as local directories was rejected: it confuses
  identity with location and risks unintended local access.
- A second connection or authorization subsystem was rejected because the paired
  host and existing plugin grants already own those responsibilities.

## Consequences

The change includes an optional project group binding, shared/RACP contracts,
SDK/process/panel forwarding and a minimal remote project user path. Existing
local calls and project data remain compatible. Remote editing, terminals and
other plugin contributions are outside this decision. Tests cover upgrades,
restart recovery, create/select/read, capability failure, denial and late-result
safety without using a real user profile.
