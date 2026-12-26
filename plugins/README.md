# Locally maintained plugins

## Source and runtime ownership

AsterDesk-owned plugin source lives under `plugins/<name>/` in this repository.
Implement changes in a dedicated request branch/worktree; merge only through the
repository delivery gates. Do not load a disposable development worktree as a
permanent runtime location. Third-party plugins retain their publisher-owned
source repositories; this directory is not a mirror of marketplace packages.

Keep settings, authorization state, snapshots, logs, engine installations,
`node_modules`, release packages and unpacked runtime copies outside Git.
Installed plugin data belongs to the host's plugin data directory, keyed by
plugin ID. Never rename an ID merely to move its source or runtime directory.

## Local inventory

| Source | ID | Role |
| --- | --- | --- |
| `glass-themes/` | `local.glass-themes` | Local glass themes (`aurora`, `winter-night`); preserve local user styling |
| `session-orchestrator-local/` | `pi.session-orchestrator` | Locally maintained SessionTask integration |
| `computer-use/` | `cn.star.computer-use` | Existing CUA; retain until explicitly retired |
| `slipwing-native/` | `cn.star.slipwing-native` | Thin bridge to separately installed, unmodified Slipwing |
| `pi.live-voice/` | `pi.live-voice` | Bundled live voice chat plugin; still shipped in the desktop installer |

The application ships bundled plugins such as the browser, file manager, task
progress and Wallpaper Engine from `apps/desktop/resources/plugins/`. Voice chat
source lives here under `plugins/pi.live-voice/` and is still copied into the
desktop package (`resources/plugins/pi.live-voice`). Keep it updated with the
desktop release.

## Release and relink

1. Run the plugin's tests and `pi-plugin check <source-directory>`.
2. Change the manifest version whenever distributed content changes. Compare
   file hashes, not version labels alone. Keep previous artifacts immutable.
3. Run `pi-plugin pack <source-directory> --out <external-release-directory>`.
   Record the artifact checksum, source base revision and any uncommitted source
   state. An uncommitted candidate is not a published Git revision.
4. Load from a durable versioned runtime directory, not the request worktree.
   Use Extensions -> Load local plugin and review the same ID and permissions.
   Reload alone reuses the old registered path and does not relink it.
5. Verify the registered version/path, activation scope, settings and a safe
   representative user path. Keep the old directory until validation succeeds.

The current host's local-folder registration resets the row to enabled/global.
Settings remain ID-bound, but disabled or project-scoped plugins need special
care. Never relink a disabled plugin as a routine repair: it would start before
it could be disabled again. Prepare a recovery artifact and leave it disabled
until the user explicitly chooses to activate it. Do not edit a running host's
registry JSON; a later host write can overwrite the edit.
