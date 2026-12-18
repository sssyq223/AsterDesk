# ADR 0303: Move work-panel browser and plugin views from native views to `<webview>`

- Status: Accepted; implementation under desktop acceptance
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
`browser-view.ts:10-16` says "the view always composites above renderer content"
and `plugin-view-host.ts:36` says "a `WebContentsView` always draws above
renderer content".

Consequences for the user: toasts (`.toast-viewport`, `z-index: 1200`),
dialogs (`.overlay`, `z-index: 40`), context menus and tooltips that land on the
browser panel are painted underneath it and become unreadable or unclickable.
No z-index value can fix this, because the two surfaces are not in the same
compositing tree.

The current mitigation is `lib/blocking-overlay.ts`: a ref-counted registry of
open overlays that makes the renderer report `blocked` and detach the native view
(`WorkPanel.tsx:1114-1115`, `PluginViewTab.tsx:111`). That trades one defect for
another — the browser blanks out entirely instead of being covered. Nineteen
portal components also never call `useBlockingOverlay()`, so dialogs still get
clipped.

### The browser is two native layers, not one

This is the part that determines the migration cost, and it is easy to miss:

```
main window DOM
  └─ plugin view (WebContentsView)   → resources/plugins/pi.browser/views/browser.html
       toolbar, address bar, history UI
       └─ page guest (WebContentsView) → the actual web page
            positioned over the rect that browser.html reports
```

`browser.html:174` declares `<div class="guest" id="guest">` as a placeholder;
`browser.html:365-368` measures it with `getBoundingClientRect()` and reports the
rect as a "hole" to the main process, which positions the page guest there. So
the page is a second native view sitting on top of the toolbar view.

Two consequences:

1. Converting both to `<webview>` improves stacking against the **main window**,
   which is where the reported defect lives, but it does **not** by itself remove
   the need to synchronise the page rect inside the plugin document. A
   `<webview>` is still an isolated guest; the plugin's own menus cannot
   `z-index` across another guest's document boundary.
2. So "delete the whole geometry chain" is wrong. Either the controlled-rect
   protocol stays, or the built-in browser toolbar moves out of the plugin
   document into the main window's trusted DOM so CSS handles layout. The second
   is the cleaner end state and it interacts with ADR 0170 (browser ships as a
   bundled plugin).

### Comparable products (limited evidence)

Package inspection on this machine gives hints, not proof:

| Product | What was observed | Strength |
|---|---|---|
| WorkBuddy | `secure-web-preferences.js`: `case 'main': return { …, webviewTag: !0 }` | Confirms the capability is enabled for the main window. Does **not** prove every browser surface is a `<webview>`. |
| ChatGPT desktop | `package.json` is `openai-codex-electron`; across the asar `webviewTag` appears 6× and is `!1` every time; `WebContentsView(` appears once and only for the download manager; `addChildView`/`BaseWindow` appear 0×; `browserSidebar` appears 7623× | Consistent with "not on a native child view", but keyword counts cannot rule out encapsulation, a native module, or another process. |
| AsterDesk / upstream PI | structurally identical `browser-view.ts` + `plugin-view-host.ts`; byte-identical `blocking-overlay.ts` | First-hand; upstream PI has not solved this. |

Earlier drafts of this ADR overstated these as "no mainstream product uses a
native view". That claim is **not established** and is withdrawn.

### What `<webview>` actually is

`<webview>` is a DOM element in the renderer, so it shares a stacking context
with messages and dialogs and z-index applies normally. That is the property
being bought.

It is **not** a plain `div`: it is a cross-process, out-of-process guest with its
own document, and Electron's own documentation still discourages it, citing
stability. Risks named upstream include rendering, navigation, and event-routing
behaviour, and the docs reserve the right to change the internal implementation
(the element is backed by an internal shadow implementation rather than a public
stable contract). Adopting it therefore means accepting a documented technical
debt in exchange for correct layering. This ADR treats that as a deliberate
trade, not a free win.

## Decision

Move **both** the work-panel browser and plugin-contributed views from
`WebContentsView` to `<webview>`, and keep every capability they have today,
including agent control over CDP.

The migration is staged and reversible: the native backend is kept behind the
existing `BrowserHost` / `PluginViewHost` interfaces until the `<webview>`
backend passes the acceptance gate, so a failed attempt can be reverted by
swapping the backend rather than by reverting a rewrite.

What changes in responsibility:

- The renderer owns DOM placement. Stage 1 retains the main-owned geometry
  constraints (`clampGuestBounds` / `guestBounds` / `applyGuest`): the bundled
  browser toolbar and the page remain separate documents. Removing that chain
  requires the separately scoped toolbar migration, not this backend change.
- The main process keeps *owning policy and identity*: partition, permissions,
  external-link handoff, `file://` root sandboxing, history, the CDP allowlist,
  plugin egress policy, and — new — the authority to decide whether a given
  `<webview>` attach is allowed at all.
- A persistent guest layer is introduced on the renderer side so that tab and
  session switching does not destroy a live page (see R3).

Both surfaces are in scope: leaving plugin views native would preserve the same
defect for the plugin browser that was reported.

## Consequences

### Capability surface that must not regress

From `browser-view.ts` (667 lines) and `plugin-view-host.ts` (379 lines):

- multi-tab with `Map<string, PaneEntry>` and `beginPendingTab()`; switching must
  not reload the page or lose scroll/form state
- live-guest caps: `MAX_LIVE_TABS = 8` (`browser-view.ts:114`) and
  `MAX_LIVE_VIEWS = 4` (`plugin-view-host.ts:46`), both LRU
- session-scoped agent tab isolation (`browser-host.ts:104` `agentTabs`)
- `PARTITION = "persist:work-browser"` (`browser-view.ts:23`) and per-plugin
  persisted partitions (`pluginSessionPartition`)
- `setPermissionRequestHandler` denial (`browser-view.ts:608`)
- `setWindowOpenHandler` → `shell.openExternal` (`browser-view.ts:603`)
- `FSWatcher`-driven local file preview with live reload
- `isAllowedFileUrl` + `isWithinRoot` file sandbox (`browser-view.ts:576`);
  note this is the *actually granted* preview root, not necessarily the workspace
- `BrowserHistory` at `userData/browser-history.json`
- `onState` → `BrowserState` for the address bar, favicon, back/forward
- CDP via `browser-cdp.ts` with the `BROWSER_CDP_ALLOWLIST` whitelist
- per-plugin `net.domains` egress allowlist (`applyPluginEgressPolicy`,
  `plugin-view-host.ts:345-348`)
- navigation-failure propagation (`assertNavigationReady`)
- normal in-page navigation must keep working; only `window.open`-style new
  windows are routed to the system browser

### Risks

**R1 — CDP against a `<webview>` guest.** `browser-cdp.ts` attaches with
`webContents.debugger.attach("1.3")` and allows `Input.dispatchMouseEvent`,
`Runtime.evaluate`, `Page.captureScreenshot`, DOM and Accessibility reads.

`BrowserCdp` operates on a `WebContents`, not on a view, so **most of the command
layer is reusable**. The open questions are lifecycle, not API surface: attach
timing, behaviour for hidden/background guests, re-attach after a tab switch,
focus, whether `Input.*` coordinates stay guest-viewport-relative, and session
ownership. Passing three CDP commands in a PoC does not prove the migration.

**R2 — security regression (red line).** `<webview>` `webPreferences` are
renderer-supplied and therefore untrusted input.

The repository currently denies every `<webview>` globally, so this is a
reversal of an existing invariant rather than a fresh hook:

- `electron/main/index.ts:1351-1356` — on `web-contents-created`, every contents
  gets `will-attach-webview` → `event.preventDefault()`. The comment records the
  intent: "A new window that forgets to set a window-open handler therefore
  denies popups and cannot attach a `<webview>` instead of inheriting
  Chromium's defaults."
- `plugin-view-host.ts:361` and `plugin-panel-host.ts:461` — `webviewTag: false`
- `bootstrap/window.ts:203` — main window `webPreferences` has no `webviewTag`,
  so it defaults off

Required posture after the change:

- only the main window gets `webviewTag: true`; every other contents keeps the
  global deny
- `will-attach-webview` builds `webPreferences` from an allowlist rather than
  patching four fields: no plugin preload for remote pages, the installation
  directory preload only for plugins, `nodeIntegration: false`,
  `contextIsolation: true`, `sandbox: true`, `webviewTag: false` on the guest
  itself, and no `webSecurity` / `allowRunningInsecureContent` / popup overrides
- the main process holds the complete `(session, tab, plugin, view, generation)`
  association; a renderer-supplied `guestId` or `pluginId` is never treated as
  authorisation. `did-attach-webview` provides the trustworthy `WebContents`
- partition, permission handlers, and egress policy are installed **before the
  first request** — start from `about:blank`, bind policy, then navigate
- plugin sender mapping and preload bridge are ready before the first plugin call

**R3 — lifecycle moves from main process to DOM.** Today React mounts only the
active tab (`WorkPanel.tsx:1095-1119`, `key={activeTab.id}`) while the native
guest lives on in the main-process map, which is why switching tabs keeps page
state. Putting a `<webview>` inside that same component would bind guest lifetime
to component mount/unmount: switching tabs, collapsing the panel, or switching
sessions would reload pages and drop form state and scroll position.

Required: a persistent `GuestSurfaceRegistry` (or equivalent) that keeps guests
mounted and only toggles visibility. Switching tabs or sessions must not unmount;
only explicit close, LRU eviction, or plugin disable/crash may release. The 8/4
caps keep their meaning. Assigning the same `src` again must be de-duplicated in
React updates or it reloads. Hidden-guest behaviour (screenshots, sizing, input,
focus, CPU) must be measured, not assumed equivalent to native detach.

**R4 — navigation and CDP become an async mount problem.** Today the main process
creates a pending guest and starts navigating before telling the renderer
(`browser-host.ts` pending-guest design). With `<webview>` the renderer must
create the element and attach before a `WebContents` exists:

```
main allocates identity + generation
  → renderer mounts <webview>
  → attach verified and policy installed
  → guest ready
  → navigate
  → CDP attaches
```

Every wait needs timeout and cancellation. A stale callback after a session
switch, tab close, or crash must not bind to a different page. The recently fixed
agent-tab isolation, navigation-failure propagation, and favicon behaviour must
survive.

**R5 — focus and shortcuts.** A native view has its own focus domain; a
`<webview>` joins the document focus chain. Regression-test address bar input,
in-page inputs, `Ctrl+F`, `Escape`, IME composition (Chinese input), and file
drag-and-drop.

**R6 — sizing.** `setBounds` was pixel-exact; `<webview>` follows CSS layout.
Check panel resize, window maximize, and high-DPI scaling for 1px seams and blur.

**R7 — the "give way" logic changes meaning.** With `<webview>` an overlay
naturally covers the page, so `blocking-overlay.ts` must stop detaching the
browser. While any native surface remains (other plugins, detached windows), it
must keep working, so the mechanism cannot simply be deleted.

**R8 — plugin partition isolation.** Partitions are keyed by plugin id
(`pluginSessionPartition`). `will-attach-webview` must verify that the requested
partition matches the authenticated plugin identity so one plugin cannot attach
into another's session.

### Deliverables

1. `electron/main/browser-view.ts` — split the policy/state machine from the
   hosting backend; add the `<webview>` backend
2. `electron/main/browser-host.ts` — retain the clamped geometry chain, identity
   and policy in stage 1
3. `electron/main/plugin-view-host.ts` — same split, keyed by plugin id
4. `electron/main/bootstrap/window.ts` — `webviewTag: true` on the main window
5. `electron/main/index.ts` — replace the blanket deny with an allowlisted
   attach handler that rewrites `webPreferences`; other contents keep the deny
6. `src/components/workpanel/*` — `<webview>` surface plus the persistent guest
   registry; retain rect measurement for the two-document plugin boundary
7. `resources/plugins/pi.browser/views/browser.html` — either keep the reported
   rect (stage 1) or adopt the new layout once the toolbar migrates (stage 2)
8. `src/lib/blocking-overlay.ts` — stop detaching browser views; keep the
   registry for surfaces that stay native
9. `electron/main/browser-cdp.ts` — adapt guest `WebContents` acquisition and
   attach lifecycle
10. IPC — retain visibility/bounds channels; add main-window-only guest snapshots
11. tests — see Acceptance

Explicitly **out of scope**: chat scrolling, queueing, context/compaction
statistics, clipboard, memory, Rust session storage.
Detached plugin windows that use their own `BrowserWindow` stay as they are.

### Acceptance

The reported defect:

- a toast is visible, readable, and clickable while the browser is open
- "create project" and other dialogs render complete, not clipped
- context menus, dropdowns, and tooltips are not covered
- no blank flash of the page while an overlay opens (the current detach
  behaviour) and no click-through

Functional, no regression:

- repeated tab and session switching, collapse and reopen, maximize: no reload of
  a page that was not evicted; input and scroll preserved; guest count bounded
- address bar, back, forward, reload, history, favicon
- local file preview reloads on change
- external links open in the system browser; normal in-page links stay in-page
- camera/microphone/notification permissions all denied
- plugin egress allowlist and per-plugin partition isolation hold
- login cookies and persisted partitions survive restart
- IME, shortcuts, drag-and-drop, and high-DPI scaling verified on the desktop

Agent control, no regression:

- every allowlisted `pi.browser.cdp` method works (`Page.*`, `DOM.*`,
  `Runtime.*`, `Input.*`, `Accessibility.*`)
- screenshot, click, type, and AX-tree reads work
- CDP drives the correct guest after a tab switch, and a call made before the
  guest is ready returns a defined error instead of hitting a stale page
- agent works inside the right session/tab; failed navigation and crash recovery
  have defined outcomes

Security:

- a malicious renderer cannot attach an unregistered `<webview>`
- a mismatched partition or preload is rejected
- `webPreferences` overrides from the renderer are ignored

Regression budget:

- `npx tsc -p tsconfig.json --noEmit` passes
- the current failing-test **identities** are recorded as the baseline before the
  first migration commit, and new failures are compared against that list. A
  matching failure *count* is not sufficient evidence.
- Electron-level integration test for the guest lifecycle. The existing
  `browser-cdp.test.mjs` asserts on source strings and re-implements the
  algorithm; it cannot prove anything about a real guest.

### Phasing

- **Phase 0 (gate, no production changes).** A throwaway prototype on the actual
  Electron version, covering:
  - a real two-layer layout (plugin-style document + page guest) or the
    alternative "toolbar in main DOM" layout
  - DOM modal / menu / toast covering the page, visually **and** clickable
  - full CDP read/click/type/screenshot
  - tab switch, hide, collapse, reopen preserving form and scroll state
  - rejection of a malicious attach, bad partition, or injected preload

  A CDP-only smoke test is not a sufficient gate. If the prototype fails, the
  conclusion is "this backend does not work", not automatically "snapshot is the
  only answer" — evaluate the snapshot fallback on its own merits.
- **Phase 1 (compatibility layer).** Extract a `WebContents`-based control
  interface; keep main-process policy and identity; provide a `<webview>`
  backend alongside the native one. Old IPC stays until the new path is proven.
- **Phase 2 (browser pilot).** Persistent guest registry and async navigation.
  The native plugin views still exist, so `blocking-overlay` must stay active for
  them and must not be globally disabled.
- **Phase 3 (plugin migration).** Verify preload bridge, position events, plugin
  unload, partition and egress policy, and the browser toolbar boundary.
- **Phase 4 (cleanup).** Only after stabilisation: delete native `setBounds`,
  the corresponding hide logic, and obsolete IPC.

### Scope estimate

12–20 production files plus tests and documentation, depending on whether the
built-in browser toolbar also moves into the main DOM. This is a mid-sized
refactor of the work-panel hosting layer, not an application rewrite. A
responsible schedule or line-count estimate is not possible before the Phase 0
prototype.

## Alternatives considered

**Snapshot swap (`capturePage`).** When an overlay opens, replace the live view
with a static capture of the page at the same rect; the page looks unchanged and
the overlay covers it. ChatGPT's PiP snapshot card uses a transparent
always-on-top `BrowserWindow` for related composite overlays, and the `fern`
project (issue #46) reports the `capturePage()` approach.

- Pros: no change to embedding; low risk
- Cons: the page is not interactive while an overlay is open; needs new IPC;
  per-overlay capture latency; does not fix the underlying layering
- Verdict: genuine fallback, and should be judged on its own terms rather than
  treated as proof the `<webview>` route is impossible.

**Keep native views and patch each overlay.** Add `useBlockingOverlay()` to every
missing dialog.

- Pros: trivial, uses an existing mechanism
- Cons: does not fix toasts or menus without blanking the browser; the browser
  still disappears instead of being covered; every future overlay must remember
  to opt in
- Verdict: worth doing independently as a stopgap (19 portals currently miss the
  hook), but it is not a fix for the reported defect.

**Move the built-in browser toolbar into main-window DOM.** Keep the page as an
isolated guest but render chrome in trusted DOM.

- Pros: removes the hole-rect protocol, gives one CSS layout, and lets every
  overlay cover the page without special cases
- Cons: crosses ADR 0170 (browser as a bundled plugin) and widens the change —
  `resources/plugins/pi.browser` UI would move into the host
- Verdict: likely the correct end state; must be scoped as its own deliverable
  rather than smuggled into the backend swap.

## Implementation and validation (2026-10-28)

- `WorkPanelSurface` selects DOM guests by default; setting
  `ASTERDESK_WORK_PANEL_BACKEND=native` before launch explicitly restores the
  native backend. This is a process setting, not plugin-controlled input.
- Main issues a random one-shot identity, exact partition and inert
  `about:blank#asterdesk-guest-<id>` document. The global attach hook rejects
  unknown owners, partitions and replay, replacing all renderer preferences
  with a main-owned allowlist. Target navigation waits for verified attachment
  and policy installation. Remote pages receive no plugin preload.
- `WorkPanelGuestHost` has document lifetime, independent of React tab/session
  mounts and StrictMode. It never reparents a retained guest or resets `src`.
  Snapshot revisions fence initial replies against newer events. Visibility
  changes preserve geometry, input and scroll state. Browser/plugin caps stay
  8/4. Close, eviction, timeout, crash and window replacement invalidate guests.
- The fixed host layer is 21 (above the dock at 20, below settings at 30,
  dialogs at 40 and toasts at 1200). DOM overlays no longer hide these guests;
  native fallback still uses the existing blocking-overlay mechanism.
- Unit gate: `node --test test/work-panel-surface.test.mjs` covers identity,
  hostile preferences, replay, partition, IPC frame, timeout/cancel, crash and
  native fallback. Production-module integration:
  `node test/work-panel-guests.electron.mjs` runs isolated Electron fixtures,
  real CDP input/AX/viewport and full-page capture, overlay hit testing, live
  counters, state retention, LRU and cleanup. Artifacts/profile are written to
  `PI_SCRATCH_DIR` (OS temp when unset), never the user's profile.
- This fixture is not full-application acceptance. Packaged application menus,
  real IME composition, shortcuts, drag/drop, DPI transitions and native-backend
  desktop journeys still require the acceptance matrix above. Chinese text
  insertion alone is not an IME test. No claim is made that a plugin's internal
  menu can cross the separate page guest boundary.

### Input focus isolation follow-up

Real desktop testing exposed CDP `Input.insertText` writing into the host
composer despite the target DOM field being focused. The same failure was
reproduced in an isolated Electron fixture. Guest `WebContents.focus()` alone
still reproduced it; focusing the matching visible host `<webview>` element
before the guest fixes the tested route. All `Input.*` calls and the ordinary
click path now share this gate; hidden or unfocusable guests reject with
`BROWSER_INPUT_FOCUS_FAILED`. Regression tests start with a host draft focused,
assert it remains unchanged during guest text/key/mouse operations, and verify
hidden guest input rejects. This is input routing, not a permission granted to
remote page scripts.

The current foreground policy does not transfer focus on an agent's behalf.
The controller verifies that the matching host webview already owns DOM focus
and is not input-blocked, then rechecks guest admission after the asynchronous
host query. Electron can report a guest as focused after its inner input is
focused while the host draft still receives keyboard events. The isolated
fixture covers rejection in that state and explicitly grants webview focus
only when testing the authorized input path. It also retains the debugger
emitter for safe listener cleanup after native WebContents destruction.

DOM readiness now waits for the inert document's `did-finish-load`, rather than
`dom-ready`: navigating during bootstrap can otherwise resolve the next
`loadURL` promise with the bootstrap completion and return a blank page. The
same identity, partition, authorization, cancellation and timeout checks apply.

## Revision history

- 2026-10-28 — Proposed. Superseded the private draft.
- 2026-10-28 — Revised after an independent review: removed a duplicated R2
  section that a bad patch had inserted into the deliverables list; withdrew the
  "no mainstream product uses a native view" claim; added the two-layer browser
  structure, the persistent-guest and async-navigation requirements, the
  allowlist-based `webPreferences` posture, the official
  `<webview>` warning, the rollback path, and the test-identity baseline.

## Dock motion follow-up

The DOM migration retained native-view timing: session selection remounted the
panel, and guest visibility/bounds arrived asynchronously after the chat layout
changed. This could paint an outgoing browser over the incoming conversation.
The shell now keeps its identity across selection, invalidates old completion
callbacks, and retains outgoing tab props only for the bounded exit animation.
An open destination cancels the exit without replaying a full panel mount.

For the DOM backend, the inner content is pinned to the final width and right
edge, as sidebar contents already are. Only the outer allocation is animated.
The persistent guest host mirrors the dock clip and opacity locally, before
paint and through intermediate frames. It does not resize/reparent/reload a
webview to animate it, nor send per-frame presentation IPC. Main still owns
identity, visibility, bounds and all security policy; the local clip can only
restrict that presentation. Unmount suppresses stale guests before the hide IPC
round trip. Pointer and CDP input are disabled during motion/exit. The native
fallback retains its hide-before-exit protection.

Validation covers intermediate CSS frames, fixed page viewport, no reload or
form loss, input rejection during exit, A/B session switching, rapid reversals,
manual toggle, overlays and reduced motion. These are not a universal frame-rate
guarantee for arbitrary pages or transcripts; desktop acceptance remains needed.

## References

- https://www.electronjs.org/docs/latest/api/webview-tag — warning, internal
  implementation, `src`
- https://www.electronjs.org/docs/latest/api/web-contents —
  `will-attach-webview`, `did-attach-webview`
- `D:\pi-desktop` — upstream, structurally identical, no fix
- `D:\workbuddy\WorkBuddyAI\resources\app.asar` — `webviewTag: !0` (capability
  only)
- `C:\Program Files\WindowsApps\OpenAI.Codex_26.1023.6123.0_x64__2p2nqsd0c76g0\app\resources\app.asar`
  — ChatGPT desktop, `openai-codex-electron` (keyword evidence only)
- electron/electron#55248 — open: no built-in stacking API for overlapping views
- electron/electron#23863 — open: `setIgnoreMouseEvents` for `BrowserView`
