# ADR 0170: Ship the work-panel browser as a bundled plugin over public CDP

- Status: Accepted
- Date: 2026-09-06
- Deciders: AsterDesk core
- Related: [ADR 0019](0019-work-panel-subsystems.md) ·
  [ADR 0104](0104-plugin-contributed-work-panel-views.md) ·
  [ADR 0105](0105-files-as-a-bundled-plugin.md) ·
  [07-plugins](../spec/07-plugins/README.md)

## Context

The work-panel browser was a host-built launcher row (`HEADER_TOOLS`) plus a
Main-owned `WebContentsView` guest. Files already proved that a first-party
surface can ship as a bundled plugin on the public `contributes.views` channel.
Users also need the whole browser — chrome, preview, and agent CDP — to be
optional the same way: enable/disable on the Plugins page, never uninstallable.

The plugin page cannot *be* the browser. Plugin views are sandboxed, have
`webviewTag: false`, and are confined by `net.domains`. Arbitrary http(s) and
workspace files, plus Chrome DevTools Protocol, have to stay on a host-owned
guest.

## Decision

1. **`pi.browser` is a bundled plugin** in `apps/desktop/resources/plugins/`,
   enabled by default, disableable, not uninstallable. It contributes view
   `browser` (icon token `browser`, order 10) and registers the agent tool
   `Browser`.
2. **The guest `WebContentsView` (`persist:work-browser`) and debugger stay
   host-owned.** Plugin chrome is a normal plugin view. The guest is stacked on
   a content-relative hole the chrome reports through `pi.browser.setBounds`.
3. **`browser.cdp` is a public permission** (high). `pi.browser.*` is a public
   host API. Any plugin that declares the permission may call it. Bounds are
   clamped to the calling plugin view so a guest cannot cover chat/composer.
4. **Raw CDP is allowlisted and deny-by-default.** Cookie, storage, target, and
   network-interception methods are refused. No DevTools websocket is exposed.
5. **Host `BrowserPreview` remains a thin facade** (Plan/subagent name
   stability). It errors if `pi.browser` is disabled; otherwise it loads the
   authorized project or current-session scratch file into the guest when
   that session's chrome is visible and
   reveals the plugin view. Plugin CDP stays Agent-only (`plugin_*`).
6. **Automation is session-owned, not singleton.** The trusted tool invocation
   chooses the conversation's retained agent tab, independently of visible chrome.
   Background navigation creates/loads its own hidden guest and returns its actual
   state; it does not merely ask the renderer to reveal a tab. Each live guest
   owns its CDP attachment, console buffer and snapshot handles. Manual chrome
   navigation continues to operate on the visible tab.

This supersedes ADR 0105 clause 4 (Browser remains a host-built launcher) and
the host-launcher clause of ADR 0019. Guest ownership and navigation policy
are unchanged. ADR 0108's "Browser as the host-built tool" clause is likewise
superseded: the panel's launchable surfaces are plugin views.

## Consequences

- Disabling `pi.browser` removes the launcher row, agent CDP, and guest. URL
  chips fall back to `openExternal`. `BrowserPreview` fails closed.
- Third-party plugins with `browser.cdp` operate on their trusted invocation's
  session target. Last chrome `setBounds` wins only for visible presentation.
- Plan still sees `BrowserPreview`. The Browser plugin tool is also visible in Plan/Goal for the four `planSafeActions` (`navigate`, `snapshot`, `screenshot`, `console`); click/fill/evaluate/cdp stay Agent-only (ADR 0211).

### Session automation isolation follow-up

- All existing automation methods, including raw CDP and result page metadata,
  forward the async tool invocation's session id through the runtime and service
  wiring. A payload cannot select a different session. Missing targets and failed
  navigation reject rather than reading the visible conversation's document.
- Snapshot handles are opaque and unique per snapshot; a handle from another
  guest or an older snapshot is rejected. Guest destruction releases debugger
  listeners/state; tab/session cleanup and plugin disable release owned guests.
- Hidden guests retain a usable viewport (last measured bounds, otherwise
  1024x768) without changing foreground selection. Background navigation failures
  do not launch a system browser window.
- ADR 0303's foreground input safety gate remains mandatory. Explicitly native
  owned guests may use background Input via target-local
  `Emulation.setFocusEmulationEnabled`, without guest/host native focus or
  `Page.bringToFront`. Eligibility and liveness are rechecked after preparation.
  The native capability is identified by the owning surface's native WebContents,
  never inferred from a missing host. Hidden DOM raw Input remains rejected;
  foreground DOM guests retain host visibility/admission checks. Background
  bringToFront remains rejected. Returning to foreground input disables emulation.
- Background DOM click is a separate, narrowly scoped capability: the live guest
  must belong to the pane's exact live window, be non-native and navigation-ready.
  It resolves the snapshot node and invokes target-local `element.click()` without
  native/host focus, scrolling or raw Input. This is synthetic activation, not
  trusted pointer semantics. Unsupported/disconnected elements and script errors
  fail without fallback; temporary object references are released. Existing
  target-local DOM fill remains available.
- This is target/CDP isolation, not a cookie-storage migration. This revision's
  existing `persist:work-browser` partition is unchanged; per-session persisted
  partitions were not present at the implementation baseline. The Browser tool
  currently exposes navigate/snapshot/screenshot/click/fill/evaluate/console/cdp;
  dedicated press/hover/scroll/wait/tabs/select actions are not added here.
- Unit validation executes real Host/Pane/CDP modules with Electron-edge stubs,
  interleaves A/B operations, tests cleanup/failure paths, and executes AST-extracted
  production runtime handlers and service wiring. An isolated Electron 43.6.0
  native capability probe passed four cases: unattached/hidden B with A or the
  host composer genuinely focused, without changes to their values/events/focus.
  A DOM probe confirmed raw Input can write to the host composer or steal focus
  even with emulation, so that route stays prohibited. Production synthetic-click
  coverage uses real Host/Pane/CDP modules with protocol-edge stubs; real DOM
  synthetic-activation and packaged desktop acceptance remain separate gates.

### Session-local HTML preview follow-up

- Local preview authorization is shared by chat links and browser tools. The host
  resolves the bound project roots and current-session scratch, including sessions
  without a workspace, then validates canonical root and target paths. Unknown
  sessions gain no scratch access. Authorized directory links remain supported;
  child links cannot escape all authorized roots.
- Missing local-file targets fail without inferred HTTP navigation. Navigation
  failures never launch the system browser, including visible guests. Explicit
  external-open controls remain unchanged.
- Guest ownership, plugin authorization and public API remain unchanged.

## Alternatives considered

### Load the web page inside the plugin view

Rejected: would require `webviewTag`, a wildcard `net.domains`, and attaching
CDP to the wrong WebContents.

### Private host APIs only `pi.browser` may call

Rejected: the Files bar is that first-party features prove the public channel.

### Keep React `BrowserTab` chrome and only plugin-ize the launcher

Rejected: that is not “the whole default browser is a plugin.”
