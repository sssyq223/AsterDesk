# E2E-PLUGIN-editing-surfaces

## Preconditions

Use disposable plugin packages, isolated Electron userData and no production
Host/database/provider. An installed Electron binary is required; the test must
not download one implicitly. All input themes/images are synthetic fixtures.
Do not attach to a running user's desktop or use `verify:ui:*` without explicit
permission. Commands and expectations below are acceptance definitions, not a
record that they have passed.

## Representative paths

1. Load an ordinary panel and an explicit `layout: "focus"` work-panel editor.
   Open through the normal contribution/sidebar entry, retain form text and a
   document nonce, change focus/split/edit/trial/exit layout, switch tabs and
   sessions, and confirm transient width/layout is not persisted to dock prefs.
2. From a direct trusted click/key handler, request detach and dock. The focus
   native document, sender and partition remain identical, and unsaved input
   survives. Only one detached view per plugin; ordinary DOM webviews reject
   placement rather than silently reloading. Close the detached window while a
   different tab owns the dock: do not steal the active tab. Session/project
   changes and unload destroy orphaned windows/documents.
3. Capture a known colored rectangle through `view.captureRegion`; assert exact
   output CSS dimensions and pixels at non-unit zoom. Reject malformed/oversize
   bounds, child frames, widgets, stale entries, hidden views, moved contexts,
   permission revocation and excess concurrency, including changes during the
   asynchronous capture. Never return parent-window pixels. A stalled native
   capture rejects after 15 seconds but retains its permit until settlement or
   sender destruction. Destroy both hung owners and verify new captures work;
   late results must neither leak pixels nor release a permit twice.
4. Call `themes.preview` from panel and child plugin APIs with scoped CSS,
   variables and a package raster. Render the synthetic catalog, inspect and
   hit-test components, then dispose. Confirm PNG output and no preload, network,
   real user DOM or picked-file read. Reject outside-root and non-raster assets;
   exercise pending limits, timeout, unload and late capture disposal.
5. Register a local theme and start `themes.trial`. It changes appearance without
   a settings write; Keep writes once, Revert/expiry/close restore latest committed
   preference. Manual Settings selection and `app.setTheme` supersede the trial.
   Revoke/unload before Keep: no write. Once Keep's write is accepted, let it
   settle and retain the exclusive slot. Cancel a separate preview without
   dismissing an unrelated same-owner trial. A nested panel call preserves its
   remaining deadline only for its own host-bound trial.

## Automated entry points

- `node scripts/e2e-plugin-editing.mjs`: actual Electron hidden-window synthetic
  preview and native surface reparent/crop smoke. This is not full AppShell,
  trusted-gesture IPC, detached-window chrome or live-theme visual acceptance.
- `node --test apps/desktop/test/plugin-panel-capture.test.mjs
  apps/desktop/test/plugin-view-layout.test.mjs
  apps/desktop/test/plugin-view-lifecycle.test.mjs
  apps/desktop/test/plugin-view-layout-renderer.test.mjs
  apps/desktop/test/plugin-theme-api.test.mjs
  apps/desktop/test/plugin-theme-services.test.mjs
  apps/desktop/test/settings-theme-trial.test.mjs`: targeted boundary and
  representative service/component flows with external Electron/Host seams.
- `pnpm --filter @asterdesk/plugin-sdk exec vitest run src/view-editing.test.ts`:
  manifest compatibility and field validation.

## Explicit visual acceptance gap

Winter Glass/Aurora retain their package and saved IDs unchanged. A real desktop
visual check must separately compare dark/light modes, declared assets,
`variablesCss`, `windowBackground`, overlays/dialogs, and Keep/Revert behavior.
A synthetic scene cannot certify every live-app selector or scenic element.
Record tested candidate/base commits and exact checks before landing.
