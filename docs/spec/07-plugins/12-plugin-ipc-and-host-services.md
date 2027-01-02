# 12. Plugin IPC and Host Services

### User-owned browser tab audio (2026-12-12)

The bundled browser toolbar can mute or unmute its selected live tab. The host
publishes optional `audioMuted`, `audible`, and `sessionId` BrowserState fields;
older hosts leave the button disabled. Mute is in-memory tab state, preserved
across navigation, selection, and replacement of a crashed guest. Closing,
evicting, disposing the session, disabling the plugin, or exiting clears it.

`pi.browser.setAudioMuted` is a private chrome IPC operation, not an SDK or agent
API. It requires `browser.cdp`, the loaded `pi.browser` identity, a main-frame
sender from the currently visible browser view, an exact current session/tab,
and a boolean mute value. Sender identity comes from Electron, never payloads.
Detached panels, hidden views, child frames, background plugin calls and stale
targets fail closed. Failure leaves audio unchanged and shows a localized status.
The existing automation API and permission model remain unchanged.

### Restricted Browser sign-in popups (2026-12-31)

On both webview and native surfaces, Main accepts a `new-window` request
with explicit `features` only from the visible, active HTTP(S) page within
five seconds of genuine user input on that page. The grant is single-use.
Only one HTTP(S) child may be open for the page at a time. Ordinary external
links still go through `parseAllowedExternalUrl` to the system browser.

The child keeps `window.opener` for web messaging and can close itself.
It shares `persist:work-browser` under the [Browser security policy](../05-security/01-security.md).
Hiding the Browser, switching tabs, navigating the opener to a different
document or destroying it closes the child and revokes any unused grant.
Returning to the tab requires fresh input.

### Bundled Browser element picking (2026-12-31)

Main handles `browser.pickElement` and `browser.cancelElementPick` only for
the visible bundled `pi.browser` toolbar with a live `browser.cdp` grant.
It checks `sessionId` and `tabId` on start, scopes `browser:pickReady` to
`request` and accepts cancellation only from the matching sender and request.
Other plugins keep their own channels. The toolbar never receives HTML.

`IPC.event.composerBrowserElement` transfers `{ attachment, expiresAt }` and a
one-use message port to the main window. The attachment contains only
`sessionId` and `markup`. If the main Composer accepts, it requests a localized
filename. Main writes to session scratch and rechecks ownership and cancellation
before granting the file. The Composer rechecks the draft and replies with a
boolean. Only confirmed insertion returns `added`. Cancellation returns
`cancelled`; refusal shows an error.

### Conversation browser tab selection (2026-12-27)

Browser and BrowserREPL can list the calling conversation's browser tabs and
select a loaded target by stable tabId. No toolbar handoff is required.
The additive browser.cdp SDK methods are listTabs() and selectTab(tabId).
List results include tabId, title, url, active, selected and available. Listing
never creates or navigates a page. Active describes presentation; selected is
the independent Agent target and does not follow user tab switches.

The first-party renderer supplies its session tab directory through the existing
view context. Main validates session-scoped identifiers and overlays live guest
state. Restored, unloaded and evicted entries remain discoverable but are not
silently loaded by selection. Main keeps the existing live guest cache limit.
Plugins cannot supply an alternative session identity: existing browser.cdp
permission and trusted tool invocation session routing apply to both methods.

A single available candidate can be adopted without a separate selection step.
Multiple candidates require explicit selection; ambiguous title/URL matches
require clarification. Selection neither activates the UI nor reloads the guest,
and preserves its DOM, input and document identity. Closed or evicted targets
fail rather than falling through to another page. In-flight results describe
the guest captured by the operation, even if the selection changes meanwhile.
Browser UID ownership remains guest-scoped. Built-in-page requests must not
navigate an existing page just to bind it or fall back to external automation.

The private pi.browser.setAgentAccess/getAgentAccess chrome operations and
handoff UI are removed. No persistence, default native-input backend or new
permission is introduced.

## 1. Goals

Complete the plugin-related host services and UI IPC so implementation does not rely on ad-hoc conventions.

## 2. Main-process services

```text
PluginManager
 ├─ PluginRegistryStore
 ├─ ManifestValidator
 ├─ PackageInstaller
 ├─ PermissionGateway
 ├─ ContributionRegistry
 │ ├─ CommandRegistry
 │ ├─ AgentToolRegistry
 │ ├─ SkillRegistry
 │ ├─ ThemeRegistry
 │ └─ McpServerRegistry
 ├─ PluginRuntimeBroker
 │ ├─ ServiceSupervisor
 │ └─ MessageBus
 ├─ PluginPanelHostService
 └─ MarketClient
```

## 3. UI IPC (additions)

`asterdesk/plugin/openSettings(pluginId)` returns `{ opened: boolean }`. The
main-window entry checks current project activation, then the runtime opens only
the loaded plugin's declared `ui.settingsView` after grant, entry and real-path
checks. No declaration returns false; failures reject for an observable renderer
fallback to generated fields. PanelHost tracks settings independently from the
ordinary panel and destroys both on lifecycle cleanup.

The view catalog includes optional host-derived `PluginViewMeta.isSettingsView`
only when that loaded plugin's `ui.settingsView` equals the contributed local
view ID. The renderer omits those rows only when building the work-panel New
launcher. Omitted/false metadata retains ordinary launcher behavior; this is
not a plugin-controlled manifest field or a permission check. The catalog and
view-open IPC retain settings views for existing tabs.

### plugin domain
- `plugin/list`
- `plugin/detail`
- `plugin/loadDev` — open the folder picker and return what the folder
  *declares* as a permission review; nothing is registered yet
- `plugin/loadDevConfirm` — the answer to that review: register the folder as a
  development plugin and load it with the accepted permissions, which become
  the ceiling every later hot reload is measured against
- `plugin/reload` — resolve the registered plugin path, compare the manifest
  against the recorded approval, and either reload in Electron main or return a
  review when the manifest now asks for more
- `plugin/reloadConfirm` — the answer to that review: reload under the accepted
  permissions and refresh the development-plugin permission ceiling
- `plugin/installFromPath` ✅
- `plugin/installFromPackage` ✅
- `plugin/enable`
- `plugin/disable`
- `plugin/uninstall`
- `plugin/reload`
- `plugin/getLogs`
- `plugin/getPermissions`
- `plugin/grantPermissions`
- `plugin/revokePermissions`
- `plugin/openDataDir`
- `plugin/openInstallDir`
- `plugin/openPanel`
- `plugin/setAutoUpdate`
- `plugin/themes` ✅ — every loaded plugin's sanitized theme CSS, for the theme
  picker and the injected `<style>` element
- `plugin/services` ✅ — resident service status (`starting` | `running` |
  `stopped` | `failed`) plus the restart count, for the Plugins page chips

### commandPalette domain
- `commandPalette/search`
- `commandPalette/execute` keeps its single command ID form. A host-rendered
  slot supplies a second argument `{ pluginId, slotId }`. Main checks the
  current loaded instance, project scope, slot target and registered command
  owner. Invalid or stale requests fail without fallback to ordinary execution.
  The plugin list projects optional `uiSlots` from live ready plugins only.
- `commandPalette/listRecent`

### Composer transforms

`asterdesk/plugin/composerTransform` is a shell-only invoke. Its request is
`{ pluginId, runtimeId, sessionId, id, text, modelKey? }`; success returns
plain text. Only a ready, granted instance contributes localized actions in
`PluginSummary.composerTransforms`. Main checks the selected local session,
top-level sender, project, current workspace, live instance, declaration and
grant before dispatch and again after awaiting a reply. A reselection or
scope change invalidates outstanding replies even if the same IDs return.
Routing IDs never enter the callback. The session publication channel is
shared with context cards; neither permission implies the other.

### Collaboration sidebar visibility

Main derives `PluginSummary.sessionCollaborationSidebar` from the currently
loaded manifest, never from saved summary flags. Only an enabled, ready,
non-disposing runtime with the declaration contributes. If the plugin requests
`desktop.control`, that grant must still be effective. The renderer checks
activation scope for each project; only global activation covers path-less
chats. If no contribution applies, histories remain flat and paged. The
sidebar link query is not a plugin method and does not replace task summaries.

### Session context cards

- `plugin/session/active` selects or clears a local session in the main window
  top frame. A read cannot change selection. `hasContextCards` in the catalog
  reflects live granted providers; it is not an authorization token.
- `plugin/contextCards/read` returns up to 32 ordered groups (256 KiB total).
  Validate rows in both processes. Skip failed groups, abort superseded reads.
- `plugin/contextCards/action` accepts only session, plugin and group IDs,
  generation and an optional item ID. Resolve the action in Main; recheck
  frame, selection, locale, load instance, grant and both project scopes.
- `plugin/contextCards/event/changed` carries session and group identities to
  the owning frame only. Navigation and teardown discard queued refreshes.

### market domain (implemented)
- `market/search`
- `market/getDetail`
- `market/install`
- `market/checkUpdates`
- `market/applyUpdates`
- `market/listProviders` (single official provider for now)

## 4. Events (main → renderer)

- `plugin/event/changed` (installed/enabled change)
- `plugin/event/loadError`
- `plugin/event/permissionRequired`
- `market/event/updateAvailable`

The shipped `pluginChanged` event carries a `reason` so the renderer can decide
what to refetch: `install`, `loadDev`, `enable`, `disable`, `uninstall`, `crash`,
`service`, `market.install`, `market.applyUpdates`, `themes` (runtime
`themes.upsert` / `themes.remove`). `service` fires on every
supervision transition and is the cheapest of them — only the service list needs
a reload.

`settingsChanged` (`asterdesk/app/event/settingsChanged`) carries a settings
patch when the **host** writes app settings outside the renderer path — today
only plugin `app.setTheme` (`{ theme }`). The renderer merges the patch into
its store so the shell paints the new preference.

Panel bridge fixed channels also include `app.setTheme`, `themes.upsert`,
`themes.remove`, and `themes.list` (all require `ui.theme`).

## 4.1 Events (host → plugin process)

The broker also pushes one-way frames down to a plugin's `utilityProcess`:

```text
{ t: "event", event: "bus.message", subscriptionId, message }
```

There is no reply frame and no backpressure: delivery is fire-and-forget so a
wedged subscriber cannot stall the publisher. The child dispatches to the handler
registered for `subscriptionId` and to any `pi.events.on` listener; a throwing
handler is logged, never fatal. This is the same channel that finally makes
`pi.events.on` / `off` real (see
[03-plugin-api.md](03-plugin-api.md) §5).

## 5. ContributionRegistry behavior

### Registration
- key must be unique
- Plugin commands share the prefix: `plugin.<pluginId>.<commandId>`
- Plugin tool prefix policy: `plugin_<pluginIdSafe>_<toolName>` (fixed in the implementation)

### Query
- The command palette only queries contributions that are enabled + loaded successfully
- Agent sees registered tools; Plan receives no plugin tools regardless of risk
  or grant state

### Deregistration
- Remove everything on disable/unload/uninstall, including stopping resident
  services, disconnecting MCP servers, dropping bus subscriptions, and removing
  the plugin's themes from the picker

## 6. RuntimeBroker call chain

Plugin API call:

```text
plugin runtime
 → RPC to PluginRuntimeBroker
 → PermissionGateway.check
 → Host service execute
 → audit log
 → response
```

### 6.1 Allowlist names and audit operations for the real-time capabilities

The broker's `HOST_API_ALLOWLIST` gains three implemented entries, all gated on
`keyboard.globalShortcut`:

- `keyboard.registerGlobalShortcut`
- `keyboard.unregisterGlobalShortcut`
- `keyboard.listGlobalShortcuts`

Their audit operations are `keyboard.globalShortcut.register`,
`keyboard.globalShortcut.unregister`, and `keyboard.globalShortcut.trigger` (a
shortcut that fired). Register and trigger entries record the accelerator and
command; no key events and no input text are ever recorded.

The socket capability is implemented: `net.websocket.connect` /
`net.websocket.send` / `net.websocket.close` are registered in the same
allowlist, gated on `net.websocket`. Its audit operations are
`net.websocket.connect` and `net.websocket.close` (plugin id and result, never
payloads, headers, or keys), plus a refused `net.websocket.send`; a successful
send is not audited. Frames travel back to the owning plugin only, as the host
events `net:websocket:open`, `net:websocket:message`, `net:websocket:close`,
and `net:websocket:error`.

The audio names are registered in the same allowlist:
`audio.getInputDevices`, `audio.openInput`, `audio.closeInput`,
`audio.getCaptureState`, `audio.onInputFrame`, `audio.offInputFrame`,
`audio.openOutput`, `audio.writeOutput`, `audio.stopOutput`, and
`audio.closeOutput`. The permission gate runs first, so an ungranted call is
refused with `PERMISSION_DENIED` under `audio.capture.background` /
`audio.playback.background`, exactly like any other gated API. This host has no
device backend yet, so every call that passes the gate is audited as an
`UNSUPPORTED` refusal — `{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }` —
and rejected with that code; the two synchronous registration helpers
`audio.onInputFrame` / `audio.offInputFrame` throw it synchronously. Reserved
audit-operation names for the device service: `audio.input.open` /
`audio.input.close`, `audio.output.open` / `audio.output.stop` /
`audio.output.close` (ADR 0257).

## 7. PanelHost interaction

- Create an isolated view when opening a panel
- Pass in pluginId / theme tokens
- Destroy the view and message subscriptions on close. Cleanup that needs a
  `webContents` identity copies that id before the window is destroyed; the
  `closed` handler must not read `webContents` on a destroyed window, or the
  host surfaces an uncaught `TypeError: Object has been destroyed`.
- The preload exposes `pluginBridge.getDroppedFilePath(file)` without exposing
  Node to the page. A panel may call `fs.registerDropped` with that path; the
  host consumes a sender-bound recent drop record once and issues a one-file
  read grant for `fs.stat` / `fs.readRange`.

Panel bridge file channels are permission-gated as follows:

| Channel | Required permission |
|---|---|
| `fs.readText`, `fs.stat`, `fs.readRange`, `fs.readPreview`, `fs.openDefault`, `fs.reveal`, `fs.glob`, `fs.list` | `fs.read` |
| `fs.registerDropped` | `fs.read` plus a real drop gesture |
| `fs.writeText` | `fs.write` |

## 8. Failure isolation

- Plugin API timeout: return TIMEOUT
- runtime crash: mark load_error, clean up contributions
- panel crash: only close the panel, do not unload the plugin (can prompt to reload)

**Implemented (2026-07-29, ADR 0008):** the broker lives in
`electron/main/plugin-runtime.ts` and every plugin call is a request to the
plugin's own `utilityProcess`. Budgets: load 15s, lifecycle hook 5s, command 30s,
tool 110s (under host-core's 120s tool budget). On process exit the broker
rejects pending calls with `PLUGIN_CRASHED`, deregisters that plugin's commands
and tools, closes its panel, writes a `plugin.crash` audit entry, and emits a
toast plus `pluginChanged` to the renderer.

## 9. Acceptance

1. The plugin list IPC works
2. The command palette IPC can execute plugin commands
3. Start/stop triggers contribution registration/deregistration
4. The market IPC runs end-to-end under a mock provider (later milestone)

## Appendix: agent-tool dispatch protocol (implemented M5)

Plugin agent tools execute in the desktop runner (Electron main), while the
permission gate and result envelope stay in host-core:

1. Model calls `plugin_<pluginIdSafe>_<toolName>`; the sidecar forwards it
   to host `tools.execute` like any built-in tool.
2. host-core resolves the durable operating mode first. In Agent it runs the
   normal permission flow (risk, session grants, 120s timeout), then emits
   notification `plugins.execute`
   `{ executionId, sessionId, toolCallId, toolName, args, turnId }`. `turnId` is
   the runtime turn identity, forwarded unchanged so the plugin tool context can
   be matched against the `session:turnEnded` event.
3. Plan calls fail at the host policy step with `PLUGIN_DISABLED_IN_PLAN`; they
   never reach Electron or the plugin runtime. Agent calls continue with
   Electron main executing the registered plugin tool JS and answering via RPC
   `plugins.resolveExecution` `{ executionId, ok, content, errorCode? }`.
4. host-core resolves the pending execution and returns a standard
   `ToolsExecuteResult` to the sidecar. Dispatch timeout maps to
   `TOOL_TIMEOUT`; an unknown/unloaded tool maps to `TOOL_NOT_FOUND`.

The model-facing registry gains plugin tools per prompt: main passes registered
defs (`fullName`, description, JSON-schema parameters) to `agent.prompt`, and
the runtime keeps them in a deferred catalog instead of serializing every
schema into the first request. The model loads a matching plugin tool through
the local `ToolSearch` tool; the next turn receives the selected schema and
then uses the same host permission/dispatch path above. Covered by protocol
smoke scenario E2E-024 and the runtime-loading scenario E2E-008a.

Tools discovered from a plugin's MCP servers enter the same registry under
`plugin_<pluginIdSafe>_<serverId>_<toolName>`, so steps 1–4 above are unchanged;
only step 3 differs internally, forwarding to the MCP client instead of plugin JS.

Skills use a separate, simpler path. The catalog (id, name, description) is part
of the base system prompt, the `Skill` schema is itself deferred behind
`ToolSearch`, and its body is fetched by a local `Skill` tool that Electron main
serves directly — the sidecar never holds skill text, and a skill document
reaches the model only when it asks for it (D174/D185).
