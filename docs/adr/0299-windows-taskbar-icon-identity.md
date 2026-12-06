# ADR 0299: Windows taskbar icons require a shell identity

- Status: Accepted
- Date: 2026-09-28
- Deciders: AsterDesk desktop maintainers
- Related: [ADR 0278](0278-canonical-application-id.md), [ADR 0197](0197-windows-portable-exe.md)

## Context

A packaged AsterDesk window could show a blank white document icon on the
Windows taskbar even when the ICO file existed, loaded successfully, and the
portable executable contained an embedded icon. Replacing the ICO, clearing
the Windows icon cache, restarting Explorer, and rebooting the machine did not
fix the running taskbar item.

The failure had two independent parts that were easy to conflate:

1. The packaged window must receive a usable native icon. Passing a path to
   `BrowserWindow.setIcon` is not enough for diagnostics; the path must be
   loaded through `nativeImage.createFromPath` and checked with `isEmpty()`.
2. Windows must be able to associate the running process with a shell link
   carrying the same AppUserModelID. `app.setAppUserModelId(APP_ID)` sets the
   process identity, but it does not add `System.AppUserModel.ID` to an
   arbitrary desktop shortcut.

## Decision

1. Keep the canonical PI-compatible Windows resource chain:
   `apps/desktop/build/icon.ico` is the electron-builder `win.icon`, and the
   same file is copied to packaged `resources/app-icon.ico`.
2. Resolve `app-icon.ico` from `process.resourcesPath` in packaged builds and
   set the main window icon from a non-empty Electron `nativeImage`.
3. Keep the canonical application identity `net.aiuo.asterdesk` in Electron
   and write that exact value to `System.AppUserModel.ID` on desktop and Start
   Menu shortcuts. The shortcut target remains the stable portable executable;
   an icon path may point to the packaged `app-icon.ico`.
4. Treat icon-cache resets as a refresh step only. They cannot repair a
   missing shell identity or an invalid shortcut property.

Notification header amendment (2026-12-06): keep this ICO/window/taskbar chain.
The Windows notification identity additionally registers a dedicated PNG via
`DisplayName`/`IconUri` under the current user’s owned AppUserModelId registry key,
as described in ADR 0187. That header resource must not replace window icons or
shortcut ICO metadata, add body imagery, or overwrite COM activation values.

## Verification checklist

Run these checks after changing packaging or shortcut creation:

1. Confirm `build.win.icon` is `build/icon.ico` and the Windows extra resource
   is `build/icon.ico` → `app-icon.ico`.
2. Confirm the packaged resource exists and is readable by Electron:
   `resources/app-icon.ico`; `nativeImage.createFromPath(path).isEmpty()` must
   be `false`.
3. Confirm the shortcut target exists and the Shell property
   `System.AppUserModel.ID` is exactly `net.aiuo.asterdesk`. Inspecting only
   `WScript.Shell.CreateShortcut().IconLocation` is insufficient because it
   does not expose the AppUserModelID property.
4. Start the application through the shortcut, not only by launching the EXE
   directly. Check the visible window's `WM_GETICON` values for both the large
   (`wParam = 1`) and small (`wParam = 0`) icon; both must be non-zero.
5. Only after those checks, refresh Explorer or clear the icon cache if the
   shell still displays an older cached image.

## Pitfalls recorded

- Do not replace the canonical ICO with a hand-built DIB ICO or an external
  PNG merely because Windows displays a blank icon. That changes the resource
  contract and can make shell extraction less compatible.
- Do not conclude that a valid ICO file proves the taskbar path is correct.
  The taskbar item is resolved through process identity and shortcut metadata.
- Do not use a direct EXE launch as the only test. A portable EXE can run while
  the desktop shortcut used by the user lacks the shell identity property.
- Do not treat a full reboot as proof that cache is the cause. A reboot reloads
  the same malformed shortcut and reproduces the same white icon.
- Do not leave the desktop shortcut and Start Menu shortcut with different
  AppUserModelIDs; Windows may create duplicate or generic taskbar entries.

## Consequences

The desktop and Start Menu launch paths now share the application identity,
window icon resource, and portable target. Future packaging changes must keep
the resource names and AppUserModelID aligned; an icon test that checks only
file existence is not sufficient.
