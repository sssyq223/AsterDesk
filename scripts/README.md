# scripts

Repository automation. Every script here is invoked from a `package.json`
script, from a GitHub workflow, or by hand during a release; the alias column
gives the invocation the rest of the documentation quotes.

## Release gates

These are the checks that block a release. `release.mjs` runs the
release-documentation gate itself and refuses to tag while any version surface
disagrees, so a green `check:release-docs` is a precondition, not a substitute.

| Script | Alias | Purpose |
|---|---|---|
| `release.mjs` | `node scripts/release.mjs <version> [--tag]` | Bump every workspace version surface, commit, and optionally create the `vX.Y.Z` tag the Release workflow builds from |
| `check-release-docs.mjs` | `pnpm check:release-docs` | Verify the changelog, its test list, `APP_VERSION`, workspace versions, Cargo versions, and both README release lines agree |
| `check-agent-policy-sync.mjs` | `pnpm check:agent-policy` | Verify `AGENTS.md` and `CLAUDE.md` share the same `Policy-Sync` token, cross-references, and non-negotiable policy anchors |
| `check-marketplace-catalog.mjs` | `pnpm check:marketplace -- --url <url> --plugin <id>` | Marketplace catalog preflight; rejects a version record missing a checksum, package URL, size, or permissions, and a catalog `author` that is not a string |
| `check-style-tokens.mjs` | run by the desktop `lint` script | Fail renderer styles that hardcode values instead of design-system tokens |

## Packaging

| Script | Alias | Purpose |
|---|---|---|
| `notarize-and-staple-macos-release-dmg.sh` | `scripts/notarize-and-staple-macos-release-dmg.sh [release-dir]` | Submit the single DMG a native macOS job produced to Apple's notary service (`xcrun notarytool submit --wait`), require `status: Accepted`, then attach and validate the ticket (`xcrun stapler staple` / `validate`); run by the Release workflow when `sign_macos` is set. electron-builder only notarizes the `.app`, so the DMG needs this separate submission |
| `verify-macos-release.sh` | `scripts/verify-macos-release.sh [release-dir]` | Fail unless the one `AsterDesk.app` and DMG under the release directory are Developer ID-signed, notarized, and stapled; run by the Release workflow after stapling |
| `macos-signing-diagnostics.sh` | `scripts/macos-signing-diagnostics.sh [--require-identity]` | Print the non-secret signing baseline before packaging (system, `codesign`, keychain identities/list/default, Xcode notary tools, Apple timestamp reachability). Informational by default, because the Developer ID identity is imported from `CSC_LINK` during packaging; `--require-identity` makes a missing Developer ID fatal |
| `macos-bundle-inventory.mjs` | `node scripts/macos-bundle-inventory.mjs <app-or-release-dir>` | Count what the signing phase has to touch: entries, Mach-O binaries, `.dylib`/`.node`/frameworks/nested bundles, per-directory cost, and the largest binaries (`signing-candidates`). Informational; run after every macOS package build |
| `macos-signing-watchdog.mjs` | `node scripts/macos-signing-watchdog.mjs [options] -- <command>` | Run a long silent phase (`electron-builder` signing, `notarytool submit --wait`) with a heartbeat, phase tracking, stall diagnostics (last file, `ps` state, codesign log tail), per-file codesign timings, and a hard timeout that fails instead of hanging; it forwards the child output and exit code unchanged and redacts `CSC_KEY_PASSWORD`/`APPLE_APP_SPECIFIC_PASSWORD`/`CSC_LINK` values plus `--password` arguments |
| `macos-codesign-shim.sh` | used by `macos-signing-watchdog.mjs` | PATH shim that timestamps every `codesign` invocation and then executes the real `codesign`; inert unless `PI_CODESIGN_LOG` is set |
| `export-linux-asar.mjs` | `node scripts/export-linux-asar.mjs` | Copy the Linux `linux-unpacked/resources/app.asar` into the versioned release asset used for system-Electron repackaging |
| `check-linux-host-glibc.mjs` | `node scripts/check-linux-host-glibc.mjs [bin]` | Fail a Linux host-core binary whose needed glibc is above 2.35 |
| `make-icon.py` | `python3 scripts/make-icon.py` | Derive the package PNG, the macOS tray template, and the iconset/ICNS from the canonical PNG |
| `make-taskbar-badges.py` | `python scripts/make-taskbar-badges.py` | Render the Windows `1`–`99` / `99+` PNG sprite with Pillow and the installed Segoe UI Bold font; ships raster images only |
| `publish-screenshots.py` | `python3 scripts/publish-screenshots.py` | Publish documentation screenshots |

## Development

| Script | Alias | Purpose |
|---|---|---|
| `dev-electron.mjs` | `pnpm dev`, through `predev` | Launch Electron against the dev server. On macOS it builds and reuses the fingerprinted branded host bundle under `.cache/electron-dev/` |

## End-to-end

Follow `AGENTS.md` for applicable offline candidate checks and explicit
authorization of live providers, running user instances and `verify:ui:*`. The scenarios
they cover are specified in
[the E2E test plan](../docs/spec/06-delivery/04-e2e-test-plan.md).

| Script | Alias | Purpose |
|---|---|---|
| `e2e-browser-mute.mjs` | `node scripts/e2e-browser-mute.mjs` | Isolated production browser chrome/IPC/native audio control; DOM by default, optional native backend |
| `e2e-markdown-table.mjs` | `node scripts/e2e-markdown-table.mjs` | Isolated Electron table copy, CSV download, streaming preview, focus, narrow layout and failure handling |
| `e2e-copy-tex.mjs` | `node scripts/e2e-copy-tex.mjs` | Real Chromium selections over production Markdown and the formula-copy hook; no live model |
| `e2e-fast-mode.mjs` | `node scripts/e2e-fast-mode.mjs` | Offline settings, command, Composer, preload and Host/SQLite Fast mode journey; build host-core first, optional `CARGO_TARGET_DIR` or `ASTERDESK_HOST_BIN` |
| `e2e-exec.mjs` | `node scripts/e2e-exec.mjs` | Standalone bundled sidecar/worker/WASM and concurrent read proxy calls using offline provider/Host fixtures |
| `e2e-smoke.mjs` | `pnpm test:e2e` | Protocol-level E2E against host-core, plus an optional live model |
| `e2e-plan.mjs` | `pnpm test:e2e:plan` | Plan state, checkpoint artifact, and approval transitions |
| `e2e-plan-ui.mjs` | `pnpm test:e2e:plan-ui` | Plan approval through the rendered UI |
| `e2e-electron-boot.mjs` | `pnpm test:e2e:boot` | Electron boot probe |
| `e2e-launcher-apps.mjs` | `node scripts/e2e-launcher-apps.mjs` | Isolated launcher search/open/pin/history journey through real renderer, preload, IPC and catalog; fake OS edges, no user profile or real application launch |
| `e2e-supervision.mjs` | `pnpm test:e2e:supervision` | Process supervision and restart behavior |
| `e2e-subagents.mjs` | `pnpm test:e2e:subagents` | Subagent registry over RPC, then through the real loader (D202) |
| `../apps/desktop/test/windows-notification-presentation.electron.mjs` | `node apps/desktop/test/windows-notification-presentation.electron.mjs` | Isolated Windows native-image, taskbar overlay and notification mark-read integration; no native banners or production profile |
| `../apps/desktop/test/notification-focus.electron.mjs` | `node apps/desktop/test/notification-focus.electron.mjs` | Isolated React/store/IPC notification acknowledgement and taskbar attention on native minimize/restore, plus exact interactive banner dismissal on focus/navigation; synthetic Host and native banners, preserving other chats and pending memories |
| `e2e-agent-live.mjs` | `node scripts/e2e-agent-live.mjs` | Live streaming chat through agent-runtime + host-core. Requires `ASTERDESK_TEST_API_KEY`, `ASTERDESK_TEST_BASE_URL`, and `ASTERDESK_TEST_MODEL` (no defaults), so it has no `pnpm` alias |

## Continuous integration

`.github/workflows/ci.yml` runs two jobs on pushes to `main`, on pull requests,
and on manual dispatch, skipping both when a change touches only `docs/**` or
`**/*.md`:

- **JS build / typecheck / lint / test** — `pnpm install --frozen-lockfile`,
  `pnpm build:js`, `pnpm --filter @asterdesk/desktop typecheck`, `pnpm lint`,
  `pnpm -r --if-present test`
- **Rust host-core test** — `cargo test -p host-core --locked`

`.github/workflows/docs-check.yml` covers the paths `ci.yml` ignores: it runs
`pnpm docs:check` (the docs locale pair check) when `docs/**`, the READMEs, the
shared changelog sources, or the check scripts change. `check:release-docs` is
deliberately not in CI because it fails on rc versions by design.

`.github/workflows/release.yml` builds on a `v*.*.*` tag. A `verify` job first
repeats the `ci.yml` checks (a tag push does not trigger `ci.yml`), and the
build matrix waits for it. Each platform runner then
validates the tag against `apps/desktop/package.json` before packaging, then
runs the native `dist:mac`, `dist:win`, or `dist:linux` command. The Linux
job uses Ubuntu 22.04 so host-core stays on glibc 2.35, then
`scripts/check-linux-host-glibc.mjs` refuses a binary that needs a newer
glibc. The Linux runner also exports the exact app.asar from `linux-unpacked`
as a versioned release asset; the macOS matrix covers arm64 and Intel x64 and
the publish job assembles the GitHub Release. Tag builds Developer ID-sign,
notarize, and staple macOS artifacts; `workflow_dispatch` may set
`sign_macos: false` only for unsigned debug artifacts. See the [release
runbook](../docs/spec/06-delivery/06-release-runbook.md).

## Windows notification header artwork

`python scripts/make-notification-icon.py` derives the tightly framed 256px
`apps/desktop/build/notification-icon.png` from the canonical `icon_1024.png`.
`make-icon.py` also invokes it when regenerating platform resources. This PNG
is dedicated to notification identity; shortcut/window ICO files remain separate.
Run `python scripts/test-notification-icon.py` to verify framing and generation,
and the desktop `windows-notification-identity.test.mjs` for native registration,
cache lifetime, failure handling and isolated temporary-registry coverage.
