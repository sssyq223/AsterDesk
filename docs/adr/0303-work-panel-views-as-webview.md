# ADR 0303: Move work-panel browser and plugin views from native views to `<webview>`

- Status: Proposed
- Date: 2026-10-28
- Deciders: AsterDesk core
- Related: [ADR 0019](0019-work-panel-subsystems.md) ·
  [ADR 0104](0104-plugin-contributed-work-panel-views.md) ·
  [ADR 0170](0170-work-panel-browser-as-bundled-plugin.md) ·
  [01-ipc-protocol §13a](../spec/03-runtime/01-ipc-protocol.md)

## Context

The work-panel browser and plugin-contributed views are `WebContentsView`s
attached with `window.contentView.addChildView()`. A native view always
composites above the renderer, which the code already documents:
`browser-view.ts` says "the view always composites above the renderer" and
`plugin-view-host.ts:36` says "a `WebContentsView` always draws above renderer
content".

Consequences for the user: toasts (`.toast-viewport`, `z-index: 1200`),
dialogs (`.overlay`, `z-index: 40`), context menus and tooltips that land on the
browser panel are painted underneath it and become unreadable or unclickable.
No z-index value can fix this, because the two surfaces are not in the same
compositing tree.

The current mitigation is `lib/blocking-overlay.ts`: a ref-counted registry of
open overlays that makes the renderer call `setVisible(false)` and detach the
native view. That trades one defect for another — the browser blanks out
entirely instead of being covered.

### What comparable products do

Measured on this machine (first-hand, not inferred):

| Product | Embedding | Evidence |
|---|---|---|
| WorkBuddy | `<webview>` tag | `secure-web-preferences.js`: `case 'main': return { …, webviewTag: !0 }` |
| ChatGPT desktop | renderer-side container | `package.json` is `openai-codex-electron`; across the whole asar `webviewTag` appears 6× and is `!1` every time, `WebContentsView(` appears once and only for the **download manager**, `addChildView`/`BaseWindow` appear 0×; `browserSidebar` appears 7623× |
| AsterDesk / upstream PI | `WebContentsView` | both ship structurally identical `browser-view.ts` + `plugin-view-host.ts`; `blocking-overlay.ts` is byte-identical between them |

Upstream PI has not solved this. It is ahead of this fork only in that more
dialogs call `useBlockingOverlay()`; its toast host is still unprotected.

A `<webview>` is a DOM element in the renderer, so it shares a stacking context
with messages and dialogs and z-index applies normally. That is the property we
want, and it is the route WorkBuddy takes.

## Decision

Move **both** the work-panel browser and plugin-contributed views from
`WebContentsView` to `<webview>`, and keep every capability they have today,
including agent control over CDP.

The main process stops owning native geometry. It becomes the policy authority
for what a `<webview>` may become:

- `will-attach-webview` unconditionally overwrites `webPreferences`
  (`partition`, `sandbox`, `contextIsolation`, `nodeIntegration`) and rejects
  any attach that does not match the expected plugin/session identity.
- Session partition, permission denial, external-link handoff, `file://` root
  sandboxing, history, and the CDP allowlist all keep their current semantics.
- `clampGuestBounds` / `guestBounds` / `applyGuest` are deleted; CSS layout
  replaces manual bounds.

This is required for both surfaces: leaving plugin views native would preserve
the same defect for the plugin browser the user reported.

## Consequences

### Capability surface that must not regress

From `browser-view.ts` (667 lines) and `plugin-view-host.ts` (379 lines):

- multi-tab with `Map<string, PaneEntry>` and `beginPendingTab()` — switching
  must not reload the page or lose scroll position
- `MAX_LIVE_VIEWS` LRU eviction
- `PARTITION = "persist:work-browser"` (`browser-view.ts:23`) and per-plugin
  persisted partitions
- `setPermissionRequestHandler` denial (`browser-view.ts:608`)
- `setWindowOpenHandler` → `shell.openExternal` (`browser-view.ts:603`)
- `FSWatcher`-driven local file preview with live reload
- `isAllowedFileUrl` + `isWithinRoot` local file sandbox (`browser-view.ts:576`)
- `BrowserHistory` at `userData/browser-history.json`
- `onState` → `BrowserState` for the address bar and back/forward
- CDP via `browser-cdp.ts` with the `BROWSER_CDP_ALLOWLIST` whitelist
- per-plugin `net.domains` egress allowlist (`applyEgressPolicy`)

### Risks

**R1 — CDP against a `<webview>` guest (blocking).** `browser-cdp.ts` attaches
with `webContents.debugger.attach("1.3")` and allows `Input.dispatchMouseEvent`,
`Runtime.evaluate`, `Page.captureScreenshot`. The guest `webContents` is
reachable from `webContents.fromId(guestId)` via the `did-attach-webview` event,
and `debugger` is available on it. Unproven details: attach timing, whether
re-attach is needed after a tab switch, and whether `Input.*` coordinates stay
guest-viewport-relative. **If this does not work, this ADR is void** and the
snapshot fallback applies.

**R2 — security regression (red line).** `<webview>` `webPreferences` are
renderer-supplied and therefore untrusted input. Every field must be overwritten
in `will-attach-webview`. Omitting this hands node access to arbitrary pages.
Reference configuration (from WorkBuddy): `contextIsolation: true, sandbox:
true, nodeIntegration: false, webviewTag: true`.

**R3 — focus and shortcuts.** A native view has its own focus domain; a
`<webview>` joins the document focus chain. Regression-test address bar input,
in-page inputs, `Ctrl+F`, `Escape`, and file drag-and-drop.

**R4 — sizing.** `setBounds` was pixel-exact; `<webview>` follows CSS layout.
Check panel resize, window maximize, and high-DPI scaling for 1px seams.

**R5 — the "give way" logic changes meaning.** With `<webview>` the overlay
naturally covers the page, so `blocking-overlay.ts` must stop detaching the
browser. Audit for leftover call sites.

**R6 — plugin partition isolation.** `plugin-view-host.ts` keys persisted
partitions by plugin id. `will-attach-webview` must verify the partition matches
the plugin identity so one plugin cannot attach into another's session.

### Deliverables

1. `electron/main/browser-view.ts` — drop native hosting, keep the policy and
   state machine, drive it from `did-attach-webview`
2. `electron/main/browser-host.ts` — delete the geometry chain
3. `electron/main/plugin-view-host.ts` — same migration, keyed by plugin id
4. `electron/main/bootstrap/window.ts` — `webviewTag: true` on the main window
5. new main-process `will-attach-webview` / `did-attach-webview` handlers
6. `src/components/workpanel/*` — `<webview>` surface component replacing
   rect measurement
7. `src/lib/blocking-overlay.ts` — stop detaching browser/plugin views
8. `electron/main/browser-cdp.ts` — adapt guest `webContents` acquisition
9. IPC — `browserSetVisible` and bounds channels change meaning or disappear
**R2 — security regression (red line).** `<webview>` `webPreferences` are
renderer-supplied and therefore untrusted input. Every field must be overwritten
in `will-attach-webview`. Omitting this hands node access to arbitrary pages.
Reference configuration (from WorkBuddy): `contextIsolation: true, sandbox:
true, nodeIntegration: false, webviewTag: true`.

The repository already denies every `<webview>` globally, so the change is a
reversal of an existing invariant rather than a fresh hook:

- `electron/main/index.ts:1351-1356` — on `web-contents-created`, every contents
  gets `will-attach-webview` → `event.preventDefault()`. Comment: "A new window
  that forgets to set a window-open handler therefore denies popups and cannot
  attach a `<webview>` instead of inheriting Chromium's defaults."
- `electron/main/plugin-view-host.ts:361` and
  `electron/main/plugin-panel-host.ts:461` — `webviewTag: false`
- `electron/main/bootstrap/window.ts:203` — main window `webPreferences` has no
  `webviewTag`, so it defaults off

So Phase 1 must relax this in exactly one place: the main window gets
`webviewTag: true`, and the global deny handler is replaced by a handler that
allows only an allowlisted attach after rewriting `webPreferences`. Every other
contents keeps the deny. This must be a deliberate, reviewable diff — it is the
single point where the hardening posture changes.
- external links open in the system browser, never in-app
- camera/microphone/notification permissions all denied
- paths outside the workspace cannot be opened via `file://`

Agent control, no regression:

- every allowlisted `pi.browser.cdp` method works (`Page.*`, `DOM.*`,
  `Runtime.*`, `Input.*`, `Accessibility.*`)
- screenshot, click, type, and AX-tree reads work
- CDP still drives the new tab after a tab switch

The reported defect:

- a toast is visible and readable while the browser is open
- "create project" and other dialogs render complete, not clipped
- context menus, dropdowns, and tooltips are not covered

Regression:

- `npx tsc -p tsconfig.json --noEmit` passes
- full test failure count matches baseline (3231 tests / 3114 pass / 72 fail /
  45 skipped)
- no seams under panel resize, maximize, or high-DPI

### Phasing

- **Phase 0 (gate):** a throwaway PoC for R1 only — one `<webview>`, attach
  `debugger` to its guest from the main process, run
  `Page.captureScreenshot` + `Runtime.evaluate` + `Input.dispatchMouseEvent`.
  Failure here voids the ADR.
- **Phase 1:** migrate the browser panel; satisfy all browser acceptance items.
- **Phase 2:** migrate plugin views; verify partition isolation and egress
  allowlist.
- **Phase 3:** delete the geometry chain, `blocking-overlay` browser detach, and
  obsolete IPC.

## Alternatives considered

**Snapshot swap (`capturePage`).** When an overlay opens, replace the live view
with a static capture of the page at the same rect; the page looks unchanged and
the overlay covers it. Used by ChatGPT's PiP snapshot card and by the `fern`
project (issue #46).

- Pros: no change to embedding; low risk
- Cons: the page is not interactive while an overlay is open; needs new IPC;
  per-overlay capture latency
- Verdict: fallback if R1 fails. Not the default because it leaves the
  architecture that causes the defect.

**Keep native views and patch each overlay.** Add `useBlockingOverlay()` to every
missing dialog.

- Pros: trivial, uses an existing mechanism
- Cons: does not fix toasts or menus without blanking the browser; the browser
  still disappears instead of being covered; every future overlay must remember
  to opt in
- Verdict: worth doing independently as a stopgap (19 portals currently miss the
  hook), but it is not a fix for the reported defect.

## References

- `D:\pi-desktop` — upstream, structurally identical, no fix
- `D:\workbuddy\WorkBuddyAI\resources\app.asar` — `webviewTag: !0` evidence
- `C:\Program Files\WindowsApps\OpenAI.Codex_26.1023.6123.0_x64__2p2nqsd0c76g0\app\resources\app.asar`
  — ChatGPT desktop, `openai-codex-electron`, browser not on a native view
- electron/electron#55248 — open: no built-in stacking API for overlapping views
- electron/electron#23863 — open: `setIgnoreMouseEvents` for `BrowserView`
