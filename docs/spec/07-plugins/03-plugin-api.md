# 03. Plugin API

## Trusted context strategies

Trusted agent extensions can register manifest-declared `contextStrategies`.
This is a separate opt-in history projection API, not an `onModelContext`
alias. The built-in default and native compaction remain unchanged. See
[context strategies](20-context-strategies.md) for the SDK, trust, state,
failure, cancellation, and compatibility contracts.

## Compatibility aliases

With `responseType: "base64"`, `net.fetch` returns `contentType` from
Content-Type (fallback `application/octet-stream`) and `byteLength` from the
actual bytes read before encoding (zero for empty bodies), not Content-Length.
Text responses omit both fields.

`PluginFsPreview.mtimeMs?` is the modification time in Unix epoch milliseconds
when supplied by the host. `PluginModelContextResult` names the existing
`{ text: string }` result; asynchronous hooks can still return nothing.

`PluginNetFetchInput.maxResponseBytes` is a positive safe-integer byte limit on
the decoded response stream. `maxBytes` remains supported. Each supplied value
is validated independently; when both are supplied, the smaller limit wins.
Omitting both preserves existing defaults, including the binary response cap.
These aliases do not change network permission or destination checks.

`PluginAppearance.fontScale` exposes the same normalized value as
`typography.fontScale`, for initial reads and appearance-change broadcasts.
The default is `1`. Docked plugin pages are already scaled by the host: do not
multiply CSS font sizes or page zoom again. The value is useful for canvas,
PDF, or image rendering logic. Existing typography fields remain supported.

`PluginModule.onModelContext` uses `PluginModelContextHook`, including its
abort signal and synchronous or asynchronous `{ text } | void` result. The
host awaits either form. This declaration retains the existing process-only
`agent.modelContext` permission and execution path; it does not expose
conversation content or introduce another hook channel.

The SDK helper `resolveMcpRefs(record, settings, mode?)` accepts an optional
`"env" | "headers"` mode while preserving existing two-argument calls. Callers
resolving MCP declarations must select the corresponding mode: `env` rejects
protected overrides and `headers` rejects CR/LF. Both reject dangerous record
and reference keys, NUL, and missing or invalid settings; references read own
properties only and accept non-empty strings, finite numbers, or booleans.
Validation fails rather than coercing arbitrary values or silently sanitizing
configuration (see [manifest validation](02-plugin-manifest-schema.md) §7).

## Theme variables

`pi.themes.setVariables(themeId, values)` requires `ui.theme`. The host accepts
only values for declared variables on one of the caller's themes, persists them
in private plugin settings, and refreshes an active theme without selecting a
new theme or reloading the renderer. It never accepts stylesheet text, URLs,
selectors, images, fonts, or arbitrary property names.

## SessionTask transcript labels

Desktop recognizes the session-orchestrator plugin's `SessionTask` actions in
both standalone tool rows and collapsed activity groups. `models`, `spawn`,
`send`, `status`, `list`, `result`, `wait`, `supervise`, `accept`, and `cancel`
use localized operation labels for running and settled calls. A settled spawn
label describes starting a worker, not completing the worker's task; a settled
wait describes ending the wait, not task success.

The collapsed suffix uses a bounded task title (or task brief), sent message,
or review note where applicable. Model/provider keys, session/message IDs,
flags, and raw argument objects stay in expanded details. Object and serialized
arguments have the same presentation. This is display-only: it does not alter
arguments, receipts, execution status, or native `Task` topology classification.

## 1. Design principles

`pi.ui.openSettings(): Promise<{ opened: boolean }>` opens or focuses only the
caller's `ui.settingsView`, with the granted `ui.view` permission. It returns
`opened: false` when no custom page is declared and rejects invalid/missing
entries or an unloaded plugin. It shares the existing plugin bridge, private
settings and network rules; it never chooses a different plugin or a host file.
The host Settings action uses `asterdesk/plugin/openSettings` and additionally
checks project activation. `pi.ui.closePanel()` closes only the ordinary
panel/widget; the settings window has its own host window controls. Unloading a
plugin closes both windows. Work-panel views remain separately owned.

1. Small and stable
2. Permission-driven
3. Async-first
4. Auditable
5. Do not expose host internal objects

## 2. Runtime-injected object

Inside the plugin runtime, a global is available:

```ts
declare const pi: PiPluginHostApi;
```

## 3. API overview (MVP)

> Status legend: every section below is **shipped** and enforced by
> `PluginRuntime` unless its heading or text says **Planned**. A planned
> surface is documented ahead of implementation so plugin authors can see the
> direction; it throws `UNSUPPORTED` until it lands (see §9 for the
> per-surface list).

### app
```ts
pi.app.getCapabilities(): Promise<PluginAppCapabilities>
pi.app.getVersion(): Promise<string>
pi.app.getLocale(): Promise<string>
pi.app.getAppearance(): Promise<PluginAppearance>
pi.app.setTheme(themeId: "system" | "light" | "dark" | `plugin:${string}`): Promise<void>
```

`app.getCapabilities` is a process API. `sessionTurnStarted` and
`sessionUserMessagePersisted` report the effective `session.observe` grant
and host support, not access to a specific project. Check for the method
on older hosts and treat missing flags as unavailable. See section 5.

`app.getAppearance` returns the appearance the host is currently showing so a
plugin (or its panel) can mirror the app's language and color mode exactly:

```ts
type PluginAppearance = {
  theme: string        // raw preference: "light" | "dark" | "system" | "plugin:<pluginId>:<themeId>"
  base: "light" | "dark" | "system"  // palette the preference resolves to
  locale: string       // active language tag (e.g. "en", "zh-CN")
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null
  agentCursor?: { fill: string; stroke: string } // literal user-bubble HEX palette; older hosts omit it
  typography?: { fontFamily: string | null; fontScale: number }
  fontScale?: number // alias of typography.fontScale; do not rescale docked pages
  colors?: { shell: string | null; userBackground: string | null; userForeground: string | null }
}
```

The optional typography and color fields echo non-secret host preferences.
`fontScale` uses the same normalized scale (including legacy migration) as the
main renderer. A null family restores the built-in font stack. Color values are
resolved six-digit HEX values or null; the host's dark palette suppresses user
shell and bubble tint overrides. Plugins apply these values as CSS property
values and keep their fallback on older hosts. `pluginTheme.css` includes the
active theme's sanitized runtime variable overrides after its static CSS.
Font, scale and tint changes participate in the existing live appearance event.

The desktop-control operation `session/archive` accepts one object
`{ sessionId, archived: boolean, skipPinned?: boolean }` and returns
`{ sessionId, archived, skipped?: "pinned" }`. It requires `desktop.control`,
preserves the transcript and project, and rejects a running session under the
normal session-operation and host persistence locks. `skipPinned` only skips
archiving an explicitly pinned session; restoring uses `archived: false`.
The sidebar preferences must already have been loaded by the desktop. An
unsupported/failed archive does not authorize deletion or task replay. This is
the desktop controller contract, separate from the RACP archive placeholder.

Panels read the same value through the bridge channel `app.getAppearance` and
receive live updates on the `appearance:changed` event (below). Plugin processes
receive the same event on `pi.events`. On hosts older than the channel, the call
rejects with `UNSUPPORTED`; panels should fall back to the OS preference and
their own in-panel choice.

`app.getLocale` is the same language tag as `getAppearance().locale`. Plugin-owned
UI (panels, views, widgets, settings destinations, toasts, runtime command titles)
localizes from this value. The host does not grow `{ en, "zh-CN" }` maps on more
contribution fields; generated `contributes.settings` titles stay plain strings
(ADR 0280). Host-owned identity (`manifest.i18n`) and already-shipped chrome
labels (`ui.title`, view titles, destinations) keep their existing contracts
(ADR 0267, ADR 0082).

`app.setTheme` (requires `ui.theme`, ADR 0260) applies the app theme
preference the Settings picker writes. It accepts a built-in preference or a
currently registered plugin theme id; unknown ids reject with
`INVALID_ARGUMENT`. The host persists `AppSettings.theme`, refreshes native
chrome / panel appearance, and emits `settingsChanged` to the renderer.

### themes (requires `ui.theme`)

Theme CSS can consume the host-owned `--pi-context-used-ratio` custom property
on `.composer-dock` and its descendants. The unitless value is the inspector's
unrounded **used** fraction in [0, 1], independent of the remaining/used
preference. Known zero is `0`; an unknown display value removes the property.
It tracks the selected session, including confirmed changes after compaction.
It is not a declared settings variable, a persistent value, or a plugin API
for querying session data. See [the decision](../../adr/plugin-theme-context-usage.md).

Runtime registry for the calling plugin's own themes. Works in production
without unload/reload (ADR 0260).

```ts
pi.themes.upsert(input: {
  id: string;           // local id, same rules as contributes.themes[].id
  label: string;
  base: "light" | "dark";
  css: string;          // sanitized with sanitizeThemeCss
}): Promise<void>

pi.themes.remove(themeId: string): Promise<void>
pi.themes.list(): Promise<Array<{ id: string; themeId: string; label: string; base: "light" | "dark" }>>
```

- Full ids are namespaced `plugin:<pluginId>:<themeId>`.
- `upsert` of an existing id replaces label / base / css.
- There is no per-plugin theme count cap; the CSS size cap and sanitizer still apply.
- After upsert/remove the host emits `pluginChanged` (`reason: "themes"`) and
  refreshes panel appearance, so an updated **active** theme restyles immediately.

Optional `pi.themes.preview` and `pi.themes.trial` (also panel bridge channels
`themes.preview` / `themes.trial`) add isolated synthetic previews and a bounded
Keep/Revert trial. See [editing surfaces](plugin-editing-surfaces.md) for input,
result, asset limits and compatibility. Preview never captures live app data;
trial persists only after Keep.

### plugin
```ts
pi.plugin.getId(): string
pi.plugin.getManifest(): PluginManifestV1
pi.plugin.getSettings<T=Record<string, unknown>>(): Promise<T>
pi.plugin.setSettings(partial: Record<string, unknown>): Promise<void>
pi.plugin.getDataPath(): Promise<string> // plugin-private directory
```

The installed Plugins page renders every `contributes.settings` field and
persists edits in the plugin's private settings file. Supported generated
controls are `string`, `number`, `boolean`, `select`, `json`, and `shortcut`.
Generated `title` / `description` / `enum[].label` are author-language strings;
the host does not resolve locale maps on them. A plugin that needs a localized
settings surface ships `settingsDestinations` and reads `pi.app.getLocale`
(ADR 0280). Shortcut settings are plugin-local: they invoke the declared
`command` only while the AsterDesk app window is focused and while the plugin's
activation scope matches the current project. They are never registered as
OS-global shortcuts in this release. The host emits `plugin:settingsChanged`
after a user edit so a plugin can refresh in-memory configuration.

### commands
```ts
pi.commands.register(def: {
 id: string
 title: string
 keywords?: string[]
 run: () => Promise<void> | void
}): Promise<void>

pi.commands.unregister(id: string): Promise<void>
```

Command IDs retain their existing format; the Host does not add a new namespace
or rename historical IDs. A plugin may register or update its own command. A
different plugin cannot replace that command or unregister it: those requests
fail without changing the existing command or its handler. Unregistering a
missing command remains a no-op. Unloading a plugin removes only commands
owned by that plugin; reloading can register them again.

### speech (`speech.adapter.register`)
```ts
pi.speech.registerAdapter(adapter: {
  protocol: string
  label: string
  roles: Array<"transcribe" | "synthesize">
  handle: (input) => Promise<{ kind: "text"; text: string } | { kind: "audio"; mimeType: string; data: string } | { kind: "http"; call: SpeechHttpCall }>
}): Promise<void>
pi.speech.unregisterAdapter(protocol: string): Promise<void>
```

The handle stays in the plugin process. Built-in protocol ids `openai_audio`
and `openai_chat_audio` are reserved. HTTP plans are executed by the host with
the bound provider key and must stay on that origin.

### User-invoked composer transforms

Declare `composer.transform` and `contributes.composerTransforms`. A click
in a local chat invokes `onComposerTransform({ id, text, modelKey? })` for
that action. Return a string or a promise of a string. Input and result must
contain non-whitespace and be at most 100,000 UTF-16 code units. The host
passes no attachments, transcript, project path or session ID. Text pasted
into the draft is part of the string. The result is editable and undoable,
never automatically sent. A failure, invalid output or a stale result leaves
the current draft alone. `composer.suggest` remains independent.

### Session context cards

Export `onContextCardItems({ id, sessionId, locale })` to return at most
100 rows (64 KiB serialized) per declared group. Each row needs a unique
`id` matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` and a plain nonblank
`title` (256 UTF-8 bytes). Optional: `detail` (1024 bytes), `value` (256
bytes), `status` (`idle`, `running`, `completed`, `failed`), `additions`
and `deletions` (non-negative safe integers), and an `onSelect` action token.
Export `onContextCardAction({ id, sessionId, locale, action, itemId? })`
for group and row clicks. Both hooks may be async. Action results are ignored.
Use `pi.ui.refreshContextCard(id, sessionId)` after data changes; refreshes
are coalesced and ignored outside the current selection. Do not refresh from
inside a read. Neither hook confers tool context or session read access.

### ui

```ts
pi.ui.refreshContextCard(id: string, sessionId: string): Promise<void>
pi.ui.openPanel(options?: { title?: string; focus?: boolean }): Promise<void>
pi.ui.revealView(input?: { viewId?: string; location?: string; sessionId?: string }): Promise<void>
pi.ui.closePanel(): Promise<void>
pi.ui.showToast(message: string, level?: "info"|"warn"|"error"): Promise<void>
pi.ui.notify(input: { title: string; body?: string }): Promise<void>
pi.ui.getNotificationPermission(): Promise<PluginNotificationPermission>
pi.ui.requestNotificationPermission(): Promise<PluginNotificationPermission>
pi.ui.showNativeNotification(input: {
  title: string
  body?: string
}): Promise<{ shown: boolean; permission: PluginNotificationPermission }>

type PluginNotificationPermission = "granted" | "denied" | "unknown" | "unsupported"
```

Use `pi.ui.openPanel({ focus: false })` for passive startup. New or hidden
windows show without requesting focus. Visible or minimized windows stay as
they are. Omitting the flag or passing true uses normal activation, including
restore. This option applies to one call. Older hosts may ignore it.

`ui.notify` remains an in-app Toast. Native delivery is opt-in through
`ui.showNativeNotification` and is guarded by the same manifest `notify`
permission. `requestNotificationPermission` performs the platform-native
permission probe by showing a short confirmation notification; Electron does
not expose a cross-platform read-only notification permission API, so
`unknown` is returned before the first probe and when the operating system does
not report a result. Native delivery is best-effort: an OS policy may suppress
the banner without changing the durable task notification inbox. Clicking a
delivered plugin notification restores and focuses the main window, but never
activates a session or creates a durable task notification.

### project (requires `project.create`)

```ts
pi.project.create(input: { path: string }): Promise<{
  projectId: number
  path: string
  name: string
}>
```

This creates or reuses a durable host project record without changing the
active workspace. The returned `projectId` may be passed explicitly to
`pi.session.import()` or an item in `pi.session.importBatch()`. The plugin must
hold `project.create` when it supplies a project id. Omitting `projectId` keeps
the imported session unbound; `projectPath` remains historical source metadata
and never creates a project by itself.

### Session artifacts

`pi.session.artifacts` is optional. A plugin process or authorized docked
view may use these methods for the **selected local desktop** session in
its activation scope. Detached windows, remote and imported sessions are
excluded. `expectedSessionId` asserts the selection; it cannot look up a
conversation. `session.getActive()` still needs `session.read.all`. Views
also need `ui.view` and a matching live main frame. Neither new high-risk
grant is implicit on upgrade.

- `list({ expectedSessionId, recentTurns?, beforeRevision?, limit? })` needs
  `session.artifacts.read`. Returns `{ items, turnCount, nextBeforeRevision }`
  newest first. Limit is 1-200 (default 100), recent turns 1-1000, and the
  positive revision cursor is exclusive. Empty user rounds count. Each item
  contains `versionId`, `revision`, `turnId` (originating user message ID),
  `turnNumber`, `source` (`native`, `managed-output`, `declared`), `path`,
  `outcome` (`completed`, `failed`, `stopped`), `createdAt`, `size` and
  `unavailable` (`null` or `tooLarge`). Managed paths are output-relative.
- All other calls take `{ expectedSessionId, versionId }`. `reveal` requires
  read and locates the original if still present, even for large files.
  Success returns `{ revealed: true }`. It does not restore an old version.
- `preview` and `saveAs` require **both** read and `session.artifacts.preview`.
  Preview returns `{ base64 }` up to 2 MiB. Save As returns `{ saved }` using
  a host picker; cancellation means `false`. No plugin destination or overwrite.
  Unavailable results use `{ unavailable }`: `notFound`, `tooLarge`,
  `missingOrChanged`, `previewLimit`, `exists` or `saveFailed`, as applicable.
- `session:artifactsChanged` carries only `{ sessionId, revision }` to eligible
  readers. Refresh the list; discard pending results on selection change.
  A stale selection or revoked access is an error, not an empty list.

### Automatic session titles

Only plugin processes with explicit high-risk `session.autoTitle` approval may
use these methods. Existing declarations, session history, observation and
editing grants do not confer it. It grants neither history nor model access;
`agent.complete` is separate. No panel channel is exposed.

- `pi.session.getAutoTitleContext({ sessionId })` returns `null` or
  `{ sessionId, expectedTitle, userPrompt, assistantReply?, modelKey? }`.
  Only a new, in-scope local Desktop session with a default title and a
  nonempty first human prompt qualifies. Its current fallback may already be
  the start of the prompt. Legacy, explicitly named, generated, imported,
  forked, private, hidden, deleted and remote sessions do not qualify.
  The host returns at most 1,000 Unicode code points of that first prompt
  and 500 of the first visible assistant reply before another user message.
  It never substitutes a later prompt. Attachments, tools, reasoning, delegated
  and collaboration content are excluded. `modelKey` is `providerId/modelId`.
- `pi.session.setAutoTitle({ sessionId, expectedTitle, title })` takes a
  nonblank single line of 1–80 Unicode code points. Pass `expectedTitle`
  unchanged. A manual rename (even to the same text), a different current
  title, a previous generation or an ineligible session returns
  `{ updated: false }`. Success returns `{ updated: true }` and refreshes the
  catalog without changing activity order, the transcript or the draft.

Use the existing `session:turnEnded` notification. Busy sessions reject with
`TURN_RUNNING`; pending unsaved data can cause `CONFLICT`. Missing or revoked
authorization fails with `PERMISSION_DENIED`. The host suppresses automatic
built-in model requests while a ready, approved plugin covers the project.
If it does not provide a title, the deterministic fallback remains. See the
[title decision](../../adr/plugin-auto-title.md).

### Project discovery

`await pi.projects.list()` and the `projects.list` panel bridge channel require
explicit `projects.read` consent. Older hosts may lack `pi.projects` entirely.
No arguments select a project, caller or activation scope. Missing permission
returns `PERMISSION_DENIED`; an unavailable catalog or unknown scope returns `[]`.

```ts
type PluginProjectInfo = {
  projectId: string; // decimal projects.id, not the workspace group ID
  name: string;
  primaryPath: string;
  roots: Array<{ path: string; name: string; primary: boolean }>;
};
```

Results contain one entry per in-scope durable project, most recently opened
first, then ascending numeric ID. Pinning does not change this order. Only a
group's primary row uses its display name and ordered extra roots. Each root
must also match the activation scope. The primary root is always first. If
lookup of groups fails the host returns single roots. Remote identities remain
opaque. Discard results when activation changes or the host is replaced.
Discovery neither switches the workspace nor authorizes creation, imports,
file access or history. See the [decision](../../adr/plugin-project-list.md).

### Selected session directory and embedded Browser

`pi.session.getActiveDirectory?(): Promise<PluginSessionDirectory | null>` returns
`{ sessionId, projectPath: string | null, path }` for the selected **local**
conversation. It requires effective `fs.read` with a workspace-root read policy,
not `session.read.all`; plugin project activation still applies. Host-core creates
its scratch directory. No selection, remote sessions, or a selection/scope/host
change during the operation returns `null`. It does not authorize later file
reads, which retain their own path and scope checks.

`pi.fs.openInBrowser(pathFromRoot: string): Promise<void>` opens an existing
readable `.html`, `.htm`, or `.xhtml` file (case-insensitive) in the embedded
Browser. It retains filesystem scope and symlink protections, and does not use
the operating system's default browser. A tool invocation targets its bound
session; a panel invocation captures the selected session before file resolution.
Cancellation, unloading, changed effective filesystem policy/root, or a changed
panel selection prevents dispatch after asynchronous work. Remote or unavailable
sessions are refused. No `browser.cdp` grant is needed to preview an authorized
file. The operation waits for a live, visible Browser surface with positive bounds.

`pi.browser.reveal(): Promise<void>` requires effective `browser.cdp`, surfaces
the calling conversation's selected Browser tab, and waits for visibility. It
does not navigate or reload. An expired/cancelled tool binding never falls back
to the selected UI conversation. Existing `fs.openDefault`, `fs.reveal`, and
`browser.openExternal` semantics are unchanged.

### workspace / fs
```ts
pi.workspace.get(): Promise<{
  path: string;
  name: string;
  projectId?: string;
  roots?: Array<{ path: string; name: string; primary: boolean }>;
  remote?: { path: string; readOnly: true };
} | null>

pi.fs.readText(pathFromRoot: string): Promise<string>
pi.fs.stat(pathFromRoot: string, grantId?: string): Promise<{
  size: number;
  mtimeMs: number;
}>
pi.fs.readRange(
  pathFromRoot: string,
  byteOffset: number,
  length: number,
  grantId?: string,
): Promise<{ bytes: Uint8Array; totalSize: number }>
pi.fs.readPreview(pathFromRoot: string, options?: PluginFsReadOptions): Promise<{
  kind: "text" | "image" | "binary" | "tooLarge"
  content?: string     // UTF-8 when kind is "text"
  dataUrl?: string     // data URL when kind is "image"
  size: number
}>
pi.fs.openDefault(pathFromRoot: string): Promise<void>
pi.fs.reveal(pathFromRoot: string): Promise<void>
pi.fs.writeText(pathFromRoot: string, content: string): Promise<void>
pi.fs.glob(pattern: string): Promise<string[]>
pi.fs.list(pathFromRoot: string, options?: PluginFsReadOptions): Promise<Array<{
  name: string;
  path: string;        // root-relative, usable directly with readText / list
  isDirectory: boolean;
  size?: number;       // files only
  mtimeMs?: number;    // files only; Unix epoch milliseconds
}>>
pi.fs.remove(pathFromRoot: string): Promise<void>
pi.fs.requestDirectory(): Promise<{ path: string; name: string } | null>
pi.fs.projectRoot(input: { kind: "workspace" } | { kind: "choose" } | { kind: "check"; id: string } | { kind: "release"; id: string }): Promise<{ id: string; path: string } | null>
```

`fs.projectRoot` is process-only and requires both effective `fs.read`/`fs.write`
grants with both modes rooted at `userSelected`, plus active-project scope.
It issues independent, load-owned root identities without changing
`requestDirectory` or ordinary filesystem path scopes. Feature-detect on older
hosts. Operations, errors, identity checks and lifecycle are defined by the
[project-root contract](plugin-project-roots.md).

`workspace.get` answers with the primary root — `path` and its leaf `name`,
both unchanged — plus, when that folder belongs to a project group (ADR 0249),
`projectId` and `roots`: every registered folder of the group in its own order,
primary first, each `{ path, name, primary }` (ADR 0263). `workspace:changed`
carries the same object, and main answers both from the host-owned group
records, so the event and the pull cannot disagree. A host that cannot resolve
the group omits `projectId` and `roots` — the same `{ path, name }` a plugin
already handles — and reading this metadata needs no new permission and adds no
SDK method.

`PluginFsReadOptions` is `{ workspacePath: string }`. The optional second argument
on `list` and `readPreview` must match the call's current filesystem root exactly;
it is an identity/staleness guard, not a root selector or permission grant.
Malformed options fail with `INVALID_ARGUMENT`; a stale identity fails with
`WORKSPACE_CHANGED`. Existing single-argument local calls keep their behavior.

A persisted remote project keeps its opaque `remote-project:` identity in `path`;
`remote.path` describes the bound remote root, never a local filesystem path.
Only `list` and `readPreview` support that binding, using the paired remote host's
capability-negotiated, read-only plugin-files operation. Other filesystem calls
reject remote identities rather than falling back to local I/O. Read permission,
plugin scopes, credential denial, canonical containment and bounded responses
still apply. Desktop validates responses and rechecks plugin lifetime, workspace
identity and read authorization after asynchronous work. Unavailable or older
remote hosts fail explicitly; they do not produce a successful empty result.

`fs.readPreview` classifies one existing readable file for in-app display. It
uses the same `fs.read` checks as `fs.readText`, rejects directories, and
returns `text` (capped at 512 KiB), `image` (capped at 5 MiB, as a data URL),
`binary`, or `tooLarge`. The plugin never receives an absolute path.

`fs.openDefault` opens one existing file with the operating system's default
associated application. It uses the same `fs.read` root, symlink, protected-path,
deny-list, and scope checks as `fs.readText`; directories are rejected. The host
audits the operation. A path is root-relative by default, and an absolute path is
accepted only by this action and `fs.reveal` (no other mode takes one) when it lies
inside a registered folder root of the open project — which then becomes the
containment base for the request (ADR 0249 §5, ADR 0264). That is the shape a view
uses to name a file in a project folder other than the primary one.

`fs.reveal` reveals one existing readable file in the operating system's file
manager and selects it when the platform supports that behavior. It uses the
same `fs.read` checks, rejects directories, and audits both success and failure.
It takes a path exactly as `fs.openDefault` does: root-relative by default, and
absolute when the file lies inside another registered folder root of the open
project (ADR 0264).

`fs.stat` returns the size and modification time of one existing readable file
without loading its contents. `fs.readRange` returns at most 8 MiB of bytes and
the total file size. Both use the same root, symlink, protected-path, deny-list,
scope, consent, and audit gates as `fs.readText`; offsets and lengths are
non-negative safe integers. An offset at or beyond EOF returns an empty byte
array. A `grantId` is only valid for a host-issued dropped-file grant and then
requires the matching absolute path.

Paths are relative to the mode's root — the workspace, or the directory the user
picked through `requestDirectory()` when the mode declares
`root: "userSelected"`. Which paths each mode may reach comes from `manifest.fs`;
anything outside it prompts the user, and the credential deny-list overrides both
(see [04-plugin-security.md](04-plugin-security.md) §6). `remove` is
non-recursive and moves the path to the OS trash.
Under the `workspace` root, paths are relative to the project of the tool session
that invoked the call, falling back to the visible workspace for a panel call,
which has no tool session (ADR 0266).

`list` returns one directory's entries, name-sorted, so a plugin can walk a tree
lazily instead of pulling a whole-repo `glob` and reassembling it. It applies the
same guards as `glob`, because a listing is a read: files outside the declared
read scope are omitted, denied names and protected paths are omitted, and heavy
directories (`node_modules` and friends) are skipped. Directories are always
returned so a narrow scope still yields a navigable tree, and at most 1000
entries come back per call.
The SDK exports `PLUGIN_FS_LIST_MAX_ENTRIES = 1000` as the shared cap;
this additive export does not change runtime listing behavior.

### agent
```ts
pi.agent.registerTool(tool: {
 name: string
 description: string
 risk: "low"|"medium"|"high"
 schema: unknown
 execute: (args: unknown, ctx: ToolExecContext) => Promise<unknown>
}): Promise<void>

pi.agent.unregisterTool(name: string): Promise<void>
```

Registered plugin agent tools are Agent-only contributions. During Plan the
host filters them out of the model tool list and rejects direct execution with
`PLUGIN_DISABLED_IN_PLAN`, including when the manifest risk is `low`, the user
has an `allow-session` grant, or the session permission mode is `auto`. A
successful plan approval makes the same registered tools eligible again under
the selected Agent permission policy.

```ts
type ToolExecContext = {
 sessionId: string
 turnId?: string
 /** Executor model for this session, `providerId/modelId`. Configuration, not transcript. */
 modelKey?: string
 thinkingLevel?: ThinkingLevel
 signal?: AbortSignal
 log: (msg: string) => void
}
```

`turnId` is populated for host-driven turns and matches the `turnId` of the
corresponding `session:turnEnded` event (§5).

### models (requires `models.list`)
```ts
pi.models.list(): Promise<PluginModelInfo[]>

type PluginModelInfo = {
  key: string                 // `${providerId}/${modelId}` — first slash splits
  providerId: string
  providerName: string
  modelId: string
  label: string
  supportsReasoning: boolean
  thinkingLevels: ThinkingLevel[]
}
```

Only enabled, authenticated provider rows are returned (API key, OAuth, or
`authKind: "none"`). No secrets. `models.list` is also a panel-bridge channel
so a picker page can populate itself. When the host transport is unavailable,
the call returns an empty list instead of warning (D080).

### session (requires `session.read`)
```ts
pi.session.getLlmContext(): Promise<PluginLlmContext>

type PluginLlmMessage = {
  role: "user" | "assistant" | "tool" | "system"
  content: string
  toolName?: string
}

type PluginLlmContext = {
  sessionId: string
  modelKey: string | null
  thinkingLevel?: ThinkingLevel
  messages: PluginLlmMessage[]
  truncated: boolean
}
```

The plugin cannot pass a session id. Identity is the in-flight `plugins.execute`
session (D333 / D336). Calling this outside a tool execution fails with
`INVALID_ARGUMENT`. Subagent rows are omitted. An in-flight call of the
plugin's own tool is stripped from the tail. A compaction summary replaces
pre-checkpoint history. Combined content is capped at 200k characters.

### plugin-owned sessions (P0/P1; requires the matching permission)

`session.import` imports into the caller's own namespace. The `.own` grants
limit each operation to sessions imported by that plugin: `session.read.own`
for `list`, `get` and `listMessages`, `session.update.own` for `rename`, and
`session.delete.own` for `delete`. No `.own` grant permits message edits.
Import sources must be declared in `manifest.contributes.sessionSources`;
the host supplies the localized source label and generates the durable session
and message ids. Imported sessions never bind a workspace, provider, or model;
they bind a project only when the caller supplies an existing `projectId`. The
original import values remain available in `get().history`.

```ts
type PluginSessionSourceContrib = {
  id: string
  label?: string | { en: string; "zh-CN": string }
}

pi.session.import(input: {
  source: string
  externalId: string
  title: string
  projectId?: number | null // explicit id from pi.project.create; omitted is unbound
  projectPath?: string | null
  modelId?: string | null
  providerId?: string | null
  createdAt: string // strict RFC3339
  updatedAt: string // >= createdAt
  messages: Array<{
    role: "user" | "assistant" | "tool"
    content: string
    createdAt: string // monotonic within the session
    modelId?: string
    providerId?: string
    toolName?: string
    toolCallId?: string
    toolStatus?: "success" | "error"
    toolArgs?: unknown
    toolResult?: unknown
  }>
}): Promise<{ sessionId: string; imported: boolean; skipped: boolean }>

pi.session.importBatch(input: {
  source: string
  sessions: Array<Omit<PluginSessionImportInput, "source">>
  mode?: "skip" | "fail"
}): Promise<PluginSessionBatchImportResult>

pi.session.list(input?: {
  limit?: number; cursor?: string; source?: string; updatedAfter?: string
}): Promise<PluginSessionListResult>
pi.session.get(input: { sessionId: string }): Promise<PluginSessionGetResult>
pi.session.listMessages(input: {
  sessionId: string; limit?: number; cursor?: string
  order?: "asc" | "desc"; contentLimit?: number
}): Promise<PluginSessionMessageListResult>
pi.session.rename(input: { sessionId: string; title: string }): Promise<{ updated: boolean }>
pi.session.delete(input: {
  sessionId: string; mode?: "trash" | "purge"
}): Promise<{ deleted: boolean }>
```

Import is idempotent on `(pluginId, source, externalId)`. `skip` batches
continue per item; `fail` batches validate and commit atomically. `trash` hides
the session while retaining its transcript and origin; `purge` removes both and
allows a later re-import. Undeclared import sources fail with `PERMISSION_DENIED`.
Import limits per plugin are 10 single calls and 5 batch calls per minute,
100 sessions per batch and 2,000 messages per session. Tool values are capped
at 256 KiB; reserved `__pi*` and `piDesktop.*` keys are scrubbed.

### Session history and edits

[Stage 7](../../adr/plugin-session-history.md) adds three independent high-risk
grants to the process API. Each requires explicit user consent **and** global
plugin activation, not just a manifest declaration or project activation.

| Grant | `pi.session` methods |
|---|---|
| `session.read.history` | `list`, `get`, `listMessages` using the signatures above |
| `session.update.all` | `rename`, `appendMessage`, `replaceMessages` |
| `session.delete.all` | `delete` (default `trash`, optional permanent `purge`), `deleteMessage`, `truncateFrom` |

Each covers eligible desktop sessions and all plugins' imports across projects.
Private, assistant and native CLI sessions are excluded. Trashed sessions are
hidden except for purge. An out-of-scope session is `NOT_FOUND`. Only the broker
chooses `pluginId` and scope per call. The broader grant takes precedence for
its own methods only. Otherwise separately granted `.own` and visible access
still apply; absent authorization returns `PERMISSION_DENIED`. Losing global
activation invalidates pending history reads. None of these grants includes
`getActive`, `getLlmContext`, import or another grant.

`list` and `listMessages` return `{ items, nextCursor? }`. Pass the cursor back
until absent. History pages hold up to 200 sessions or 500 messages. Message
content defaults to 64,000 characters (maximum 512,000); check `contentTruncated`.
Desktop sessions have `originKind: "created"`, `source: "desktop"`, `externalId: null`
and message `origin: "desktop"`. Imports have `originKind: "imported"`, their
source and external ID, and message `origin: "external"`. History reports actual
`bound.model`, `projectId` and `bound.workspace`; `get` includes current `modelId`,
`providerId` and `projectPath` separately from original import `history`.

```ts
type PluginSessionMessageInput = {
  id?: string
  role: "user" | "assistant"
  content: string
  createdAt: string // RFC3339, oldest first within a write
  modelId?: string
  providerId?: string
}

pi.session.appendMessage(input: {
  sessionId: string; message: PluginSessionMessageInput
}): Promise<{ messageId: string }>
pi.session.replaceMessages(input: {
  sessionId: string; messages: PluginSessionMessageInput[]
}): Promise<{ messageCount: number }>
pi.session.deleteMessage(input: {
  sessionId: string; messageId: string
}): Promise<{ deleted: boolean; deletedCount: number }>
pi.session.truncateFrom(input: {
  sessionId: string; fromMessageId?: string; keepCount?: number
}): Promise<{ keptCount: number; discardedCount: number }>
```

- The upstream input shape includes tool fields, but live edits accept only
  user/assistant text and optional ID, model and provider identifiers. Tool
  rows and control metadata are rejected, not silently dropped. Omit `id` to
  generate one. An exact append retry with the same ID is a no-op; a conflicting
  ID fails with `CONFLICT`.
- `replaceMessages` replaces the **entire** transcript with up to 2,000 rows.
  An empty array clears it. Never use a partial history page as a replacement.
- Deleting a user prompt removes its replies too. A missing message returns
  `{ deleted: false, deletedCount: 0 }`. For truncation, supply exactly one of
  `fromMessageId` (discard that row and everything after) or `keepCount` (retain
  that many leading messages, possibly zero).
- Active or settling turns block writes (`TURN_RUNNING`), including append.
  Transcript edits and session deletion also require settled persistence.
  All four message writes share 60 calls per minute per plugin; session deletion
  is limited to 20. Messages are capped at 512 KiB, payloads at 32 MiB and
  JSON depth at eight. No session creation, rebinding, batch delete or tags.
- After a successful mutation, Electron main emits the existing `sessionsChanged`
  event. Its optional `sessionId` lets the shell refresh the affected transcript
  alongside the session list without switching projects. Plugins never emit it.

### Visible conversation and composer suggestions

Permission `session.read.all` adds `pi.session.getActive(): Promise<PluginActiveSession | null>`.
The name follows PI upstream; this release grants only the native conversation
registered by the local main-window composer, within the plugin's project scope.
It does not grant session enumeration or arbitrary `session.get` access.
`listMessages` under this grant alone accepts a limit of 1–6 (default six),
`order` (default descending), and a positive `contentLimit` capped at 400
Unicode characters. It scans at most the latest 32 transcript records and returns
only completed user/assistant text. It excludes tool results, reasoning,
attachments and agent-to-agent messages. Cursors are rejected. Project changes,
window reload/teardown, host replacement and A → B → A switches invalidate
pending reads. Existing `session.read.own` imported-session access is preserved.

The active snapshot includes sessionId, the compatible optional modelKey,
projectPath (string or null), and activeTurn ({ turnId, startedAt } or null).
Paths and live turns come from the host, never renderer-supplied fields.
The session:activated event and matching events.on/off overloads follow local
selection and live-turn changes; clearing sends null. Unchanged snapshots are
deduplicated. Subscribe before calling getActive to initialize a late subscriber.
Remote and SideAsk selections are excluded. The event requires session.read.all
and current project scope; it is not an unrestricted broadcast.
Guests also require ui.view, session.artifacts.read, the main frame and matching
live view/session/project identity or standalone-panel ownership. Standalone
panels may query this snapshot only; artifact access stays docked-view-only.
No renderer.extension access is added.

Permission `composer.suggest` adds:

```ts
pi.composer.suggest(input: {
  sessionId: string; turnId?: string; text: string; ttlMs?: number
}): Promise<{ shown: true } | {
  shown: false;
  reason: "session-not-visible" | "draft-not-empty" | "stale-turn" | "replaced" | "unsupported"
}>
pi.composer.getSuggestionTarget(input: {
  sessionId: string; turnId: string; retainForSession?: boolean; replaceRequestId?: string
}): Promise<string | null>
pi.composer.suggestCandidates(input: {
  target: string; candidates: readonly string[]; ttlMs?: number
  controls?: { navigate?: boolean; regenerate?: boolean }
}): Promise<PluginComposerSuggestResult>
pi.composer.clearSuggestion(input?: { sessionId?: string }): Promise<{ ok: true }>
```

Check `pi.app.getCapabilities().then(c => c.composerSuggestionCandidates)`
before using candidate groups. Both calls require the effective grant. A probe
returns an opaque target or null, never draft content. It needs a visible empty
editor with no attachments, the latest known turn and an active project grant.
It does not replace the displayed line. The latest target for each plugin is
single-use and expires within 60 seconds. The host rechecks authorization
and turn at delivery. By default, the same editor must still be visible.
Typing (even if erased), paste, composition, plugin unload, clearing or
replacing the suggestion invalidates the target.

Accept one to three nonblank strings. Normalize each as below, deduplicate in
order and show one at a time. Up/Down and arrow buttons cycle multiple choices
without extending a temporary group's shared expiry. Tab takes just the
selected line; Escape drops the entire group. Neither temporary nor retained
groups are persisted.

For regular plugins the host folds whitespace to one line, caps text at 200 Unicode characters,
and clamps TTL to 1,000–600,000 ms (default 120,000 ms). The visible empty
composer has one suggestion slot. Tab accepts into an editable draft without
sending; Escape dismisses. Suggestions wrap using the editor typography and
width without an ellipsis or visible keyboard hint. They grow the composer
within its normal height limit; overflow remains scrollable. The personal
assistant shares its compact single-line minimum, padding, and height behavior
between predictions and editable drafts. Keyboard guidance
is retained for screen readers. Autocomplete and IME retain priority. Typing,
attachments, session switches, new turns, expiry and plugin unload clear
ordinary suggestions.
Only main-window IPC may register the visible composer or settle an offer;
plugin panels and internal invoke/RACP do not get those entry points.

#### Session-retained suggestions

With `composer.suggest`, check `composerSessionSuggestions` before opting in
at the probe, not at delivery. If absent or false, use ordinary groups when
supported. For example, register the refresh handler once at plugin load and
call `offer({ sessionId, turnId })` after a turn:

```js
async function offer({ sessionId, turnId, requestId }) {
  const target = await pi.composer.getSuggestionTarget({
    sessionId, turnId, retainForSession: true, replaceRequestId: requestId,
  });
  if (!target) return;
  const candidates = await writeFollowUps(sessionId);
  if (candidates.length) return pi.composer.suggestCandidates({
    target, candidates, controls: { navigate: true, regenerate: true },
  });
}
if ((await pi.app.getCapabilities?.())?.composerSessionSuggestions) {
  pi.events.on("composer:suggestionRegenerate", offer);
}
```

Only a visible, empty composer can issue this single-use target. Switching
sessions within the same project does not cancel it. Deliver within 60 seconds
of issuance. `ttlMs` limits delivery, not how long the renderer keeps a group.
An inactive delivery returns `{ shown: false, reason: "session-not-visible" }`
without touching the visible composer. Do not retry on activation. Returning
to an eligible session restores the group and selected index.

The renderer keeps groups for at most 64 sessions in memory only. A project
or draft change, new turn, acceptance, dismissal, clear, plugin disable or
unload, or reload invalidates the affected group. `clearSuggestion({ sessionId })`
clears the caller's offers and pending targets for that session;
`clearSuggestion()` clears them across all sessions for that plugin only.

Both `controls` flags default to false. The shell renders the requested
buttons in the left `composerControl` slot without a `renderer.extension`
grant. `navigate` requests previous, accept and next (accept alone for one
candidate). `regenerate` independently requests refresh. Only the offering
plugin receives `composer:suggestionRegenerate` with `{ sessionId, turnId,
requestId }`. Before generating, probe again with `retainForSession: true`
and `replaceRequestId: requestId`. A stale ID yields `null`. Only successful
delivery replaces the group; a failed refresh leaves it usable.

#### Bundled Tab prediction

The bundled `pi.tab-prediction` plugin and its predictions setting are both
initially disabled. Enable the plugin, review its permissions, then enable
session context predictions in its generated settings. The old excerpt-only
opt-in does not enable this setting. At most once per successful turn and three
times per rolling minute, the bundled predictor requests a read-only sample
from the live session. It uses the same model and effective context, including
retained tool results and media. Legacy model/thinking overrides are ignored;
custom instructions are appended. Provider charges may apply even with a shared
prefix. No snapshot means no suggestion, not a fallback to excerpts. This is
not an SDK capability. Plugins do not receive the snapshot or tool execution.
Sampling times out after 30 seconds without retrying or publishing a late result.
Each runtime decision logs short session and turn IDs, elapsed milliseconds,
reason, valid confidence and known stop reason when available.
Never log prompts, drafts, raw replies or provider error details for prediction.
Restoring unchanged provider replay data must not invalidate prediction on a
new turn. Changes to the captured history, including signatures, still block it.
Predict the single most likely next user message that continues the visible
work: favor the strongest grounded action or decision, and do not fall back to
a generic question. Abstain for personal, emotional or quiz-like
conversations. The draft is never sent automatically; do not predict consent
or continue after an explicit stop.
The sample returns a single-line suggestion or null to abstain. Empty strings
also abstain. Optional numeric confidence in [0, 1] is diagnostic only. Low,
missing or malformed scores never block otherwise valid text or cause a retry.
Reject malformed drafts, unexpected fields and unsafe text regardless of score.
A registered provider request hook that leaves the payload untouched does not
block prediction. Skip sampling after a replacement, in-place edit, handler
failure or unverifiable payload. Never replay hooks for the prediction.
Only this bundled predictor persists one local line per session without a TTL.
Switching before the reply or prediction completes does not cancel sampling
for a turn bound to the desktop composer. Main checks the originating session,
model and project; background results are saved without changing the active slot.
Switching sessions or restarting hides it until Main confirms access again.
Image-only paste and save preserve it; Tab retains the images. Text and IME
composition hide the line without consuming it. Keep valid offers that arrive
while typing, reporting them as not shown. Reveal the same prediction when
the draft is empty and composition ends, without sampling again. Acceptance,
Escape, a new turn, session deletion or disabling prediction clears it. It
does not complete partially typed text or send messages automatically.
Cancelling IME input into an empty draft must also reveal the saved line.
Normalize a newly inserted browser placeholder only after composition ends;
preserve intentional line breaks and never rewrite an active composition.

### usage (requires `usage.read`)

Read-only completed-turn facts for the non-deleted sessions the user can
still see. The host serves one flat fact row per turn — counters and
identifiers only; no message body, no transcript projection, and no write
path. Deliberately **no dashboard shape**: streaks, heatmaps, per-model
shares, and top-session rankings are the plugin's own computation on top of
these rows, so changing a metric definition later is never a breaking SDK
change.

```ts
pi.usage.listTurns(input?: {
  fromMs?: number      // inclusive window start, epoch ms; default toMs - 30 days
  toMs?: number        // inclusive window end, epoch ms; default now
  projectId?: number | null
  sessionId?: string
  cursor?: string      // opaque page cursor from the previous nextCursor
  limit?: number       // 1..=500 rows; default 200
}): Promise<{
  turns: Array<{
    turnId: string; sessionId: string; sessionTitle: string | null
    projectId: number | null; providerId: string | null; modelId: string | null
    startedAt: number; endedAt: number
    inputTokens: number; outputTokens: number
    cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number
  }>
  nextCursor: string | null
}>
```

Semantics:

- Only completed turns of non-deleted sessions are listed. A session the
  user deleted leaves the listing.
- Rows are ordered by `endedAt` ascending with a keyset cursor, so paging is
  stable while the window fills; the ranking a dashboard shows is its own
  sort, not the host's.
- The window spans at most 365 days; `limit` is 1..=500 (default 200). The
  Electron side validates first, and the host RPC re-checks the same bounds.
  Absent and `null` bounds are equivalent; an empty session title is returned
  as `null`.
- A missing or malformed `usage_json` yields zero cache/reasoning counters —
  never a partial row.

### session collaboration (requires `desktop.control`)

The official Session Orchestrator composes the reviewed desktop-control
catalog; this is not a second session API and it does not expose Electron
channels or the local MCP bearer token.

```ts
type SessionCollaborationOperation =
  | "session/collaboration/spawn"
  | "session/collaboration/send"
  | "session/collaboration/list"
  | "session/collaboration/status"
  | "session/collaboration/result"
  | "session/collaboration/cancel"

// All calls use pi.desktop.invoke({ operation, args: [input] }).
type SpawnInput = {
  task: string
  title?: string
  modelKey?: string
  notifyOnCompletion?: boolean
  idempotencyKey?: string
}
type SendInput = {
  sessionId: string
  content: string
  kind?: "task" | "message"
  notifyOnCompletion?: boolean
  idempotencyKey?: string
}
type ListInput = {}
type StatusInput = { sessionId: string }
type ResultInput = { sessionId: string; messageId?: string; turnId?: string }
type CancelInput = { sessionId: string; messageId?: string }
```

`spawn` returns a real durable target `sessionId` and host delivery
`messageId`. `send` addresses an existing Session ID in either direction and
reuses that session's project, model, context, and permission configuration;
`messageId` identifies one delivery and is never a worker identity. `status`
and `result` are bounded projections and do not load a full transcript.
`cancel` interrupts only the exact queued delivery or bound turn and retains
the target session and history.

A named `spawn` `modelKey` is an AI-driven delegation choice and needs that
model's own `ModelBinding.availableForSubagents` opt-in; the host answers
`PERMISSION_DENIED` for a model the user has not enabled, before creating a
worker. Omitting `modelKey` still inherits — the first enabled model, else the
default — and naming the default model's own key is that same inheritance
rather than a selection (ADR subagent-model-opt-in).

`list` returns at most 100 non-deleted Agent sessions that can receive a
message, including sessions created independently of Session Orchestrator. Each
entry contains only its Session ID, title, status, updated time, readable
provider/model labels, and bounded creation links; it does not include a
transcript, project path, credentials, or message previews. The caller can
pass the returned Session ID to `send`, and `status`/`result` remain the
authoritative detail reads.

`spawn` and `send` are valid only during the plugin's active Agent tool
invocation. The broker injects `pluginId`, source `sessionId`, source `turnId`,
and an invocation identity; plugin arguments cannot supply or override those
values. A user-facing plugin panel may use `cancel` with its own plugin
identity, but cannot use that path to send or spawn work. The host enforces
the source permission ceiling, Agent-mode target, inbox and worker limits,
idempotency, and bounded autonomous hops. A requested completion callback is
a host-owned `completion` message linked to the source delivery and is created
at most once after the actual target turn settles.
The callback is session data, not a new user authorization, and completion
messages do not trigger another callback.

The renderer may read the separate sidebar collaboration projection, but a
plugin panel cannot invoke the mutation operations outside this gateway.

### agent.run (optional; requires `agent.run`)

Process-only independent multi-turn runs with explicit messages, optional native
file tools, background status/events and stop/pause/resume/send controls. See the
[staged run contract](plugin-agent-runs.md) for SDK types, separate project
read/write grants, strict bounds and deferred features. No current chat, shell,
Plan/Goal or extensions are inherited; unsupported inputs are rejected.

### agent.complete (requires `agent.complete`)
```ts
pi.agent.complete(input: {
  modelKey: string
  thinkingLevel?: ThinkingLevel
  system?: string
  messages?: Array<{ role: "user" | "assistant"; content: string }>
  includeSessionContext?: boolean
}): Promise<{
  text: string
  modelKey: string
  thinkingLevel?: ThinkingLevel
  usage?: MessageUsage
}>
```

The host resolves credentials and runs a one-shot completion with `tools: []`
through the same path as Composer prompt enhancement. The plugin never receives
a secret. `includeSessionContext: true` also requires `session.read` and an
in-flight tool session; the host serializes that context and, if `messages` is
empty, appends `Please respond to the request.` System prompt
≤ 32 KiB; combined messages ≤ 200k characters; eight calls per plugin per
rolling 60s (`RATE_LIMITED`); 90s budget (`TIMEOUT`). Provider 429 and other
transient provider failures are retried inside the same call under the shared
provider retry budget (ADR 0206) and a `Retry-After` header is honored. Empty
model output is `INVALID_ARGUMENT`.

When the call still fails, the plugin receives the host's classified code
rather than a single generic failure — `PROVIDER_RATE_LIMITED` once the retry
budget is exhausted, `PROVIDER_UNAUTHORIZED`, `CONTEXT_TOO_LARGE`,
`NETWORK_ERROR` — so it can pace itself and report the cause. The broker
answers with whichever code the failing service classified, in the same
`data.errorCode` → `errorCode` → `code` precedence every other host boundary
uses.

### clipboard / shell
```ts
pi.clipboard.readText(): Promise<string>
pi.clipboard.writeText(text: string): Promise<void>
pi.clipboard.getHistory(): Promise<ClipboardHistoryEntry[]>

type ClipboardHistoryEntry =
  | { type: "text"; text: string; capturedAt: string }
  | {
      type: "image"
      format: "png" | "jpeg" | "webp"
      data: Uint8Array
      width: number
      height: number
      capturedAt: string
    }
pi.shell.openExternal(url: string): Promise<void>
```

`openExternal` parses `url` and opens only `http:`, `https:`, and `mailto:`
hrefs (D330 / ADR 0168). Other schemes fail with `INVALID_ARGUMENT`.

### browser (requires `browser.cdp`)

**Sign-in popups** belong to the visible, active HTTP(S) page, not the agent’s
selected tab. Selecting a tab or holding `browser.cdp` does not authorize a
popup. The [host policy](12-plugin-ipc-and-host-services.md) adds no SDK
method or agent tool. Ordinary external links still use the D330 allowlist.

**Select an element** is a user action in the bundled Browser toolbar, not
an SDK method or agent tool. Chromium inspect mode runs only on the visible
tab and excludes automated clicks and raw CDP input on that page. Picking a
link does not follow it. Esc, navigation, switching tabs or conversations,
hiding the page or closing it cancels a pending pick.

Main reads the subtree in the clicked document's isolated world, including
inside iframes. The limits are 12,000 nodes and attributes combined, depth
128 and 100,000 markup characters. Truncation is marked. The file includes
page and frame context, a selector and a restrictive content security policy.
Scripts and event handlers are omitted and password and one-time-code values
are masked. Ordinary text can still contain private data. The owning session's
main Composer inserts a removable HTML file card at the caret, preserving
text and attachments without sending a message or changing the clipboard.

The additive `pi.browser.automation(input): Promise<unknown>` API accepts:

- `{ action: "capabilities" }`: current input mode, pointer/keyboard support,
  synthetic click support, supported keys and target-local viewport settings.
  `pointer` and `keyboard` indicate native dispatch. `syntheticPointer` indicates
  untrusted coordinate gestures, independently of UID `syntheticClick`.
- `{ action: "mouse", gesture, x, y }`: move or click (`"move"`, `"click"`),
  drag (`"drag"`, required `toX` and `toY`, optional `steps` integer 1-32, default 8),
  or wheel (`"scroll"`, required `deltaY`, optional `deltaX` default 0, each within
  +/-10000 pixels, not both zero). Coordinates are finite CSS pixels inside
  the current viewport; positive Y is down. Requires `pointer` or `syntheticPointer`.
  A left-button gesture is one operation, not separate down/up calls. The
  activity cursor follows the gesture; only clicks pulse. Within an active
  document, approach from the last visible cursor position using bounded eased
  input frames over a distance-based 36–96 ms timeline (up to eight steps).
  Skip missed intermediate frames when dispatch or timers run late. Always
  reach the exact endpoint before pressing or scrolling. Unknown origins and
  moves of at most 8 CSS pixels use immediate placement. Allow one nominal
  frame for visible feedback after non-drag gestures. Held drag moves retain
  their explicit pacing. Each
  approach frame rechecks cancellation, navigation and input admission;
  interruption never continues to the press or replays input. Returns the
  gesture, final x/y, `mode` (`foreground` or `native-background` with
  `trusted: true`, or `synthetic-background` with `trusted: false`) and
  `dispatched: true`, not proof of page outcome. On interruption,
  the host attempts release off-page on the original attached document only.
  Document listeners may still observe a release or click outside the viewport.
- `{ action: "hover", uid }`: hover the latest snapshot element using admitted
  pointer input; unavailable for background webviews.
- `{ action: "press", key, shift?, ctrl?, alt?, meta?, repeat? }` sends 1–32
  paired presses (default one) to the focused element under raw Input admission.
  Modifiers are boolean. Keys include Enter, Tab, Escape, Backspace, Delete,
  ArrowLeft/Right/Up/Down, Home, End, Space, PageUp, PageDown, Insert, F1–F12,
  letters and digits. Letter names are case-insensitive. Use Shift for capitals.
  Fill does not focus the field. Repetition stops on cancellation or navigation.
- `{ action: "download", uid }` starts one direct HTTP(S) or web blob link click
  with native save confirmation. No URL or filesystem destination override.
  One active transfer per guest. Only the latest ID is retained per guest.
  Match the initiating guest and original URL, including across redirects.
  The same session and tab can use `{ action: "download", downloadId, operation }`
  with `status`, `cancel` or `wait` (timeoutMs 0–15000, default 5000).
  Wait returns the current state on timeout. States are pending, progressing,
  cancelling, completed, cancelled, interrupted and not-started (no matching
  event within 15 seconds). Report filename and received/total bytes when
  available, and path only after completion. Closing the guest releases
  tracking without deleting a user-approved file. No automatic retries.
  See [decision](../../adr/browser-chords-and-downloads.md).
- `{ action: "wait", selector?, text?, url?, state?, timeoutMs? }`: AND-combined
  CSS selector visibility, rendered text substring and exact URL. At least one
  condition is required. `state` is visible (default) or hidden (requires selector).
  Limit: 0–15000 ms, default 5000. A matched result includes URL, readyState and
  elapsedMs; timeout/evaluation failures reject. Zero performs one check.
- `{ action: "viewport", width, height, deviceScaleFactor?, mobile?, touch? }`
  or `{ action: "viewport", reset: true }`: dimensions 240–3840 CSS pixels, DPR
  1–4 (default 1); mobile defaults false and touch defaults to mobile. UA remains
  unchanged. Explicit reset restores panel metrics and disables emulated touch.

All calls retain trusted invocation session routing. A payload cannot choose a
different session/target. No raw Emulation methods are added to the CDP allowlist.
Viewport state belongs to the live target, survives ordinary navigation, and is
cleared before controlled debugger detachment or when the target is destroyed.
Concurrent viewport changes reject with BUSY; partial failure restores the previous
configuration or reports a restoration failure. Snapshots include input capabilities.

The bundled Browser tool exposes these actions plus optional `waitFor` on
click/fill/hover/press. Failed postconditions return `ok:false`,
`actionDispatched:true` and `verificationError`; the mutation is never retried.
Existing methods, permissions, persisted browser partition and Plan-safe action
allowlist remain unchanged. See [bounded automation ADR](../../adr/browser-bounded-automation.md).

```ts
pi.browser.navigate(input: { url?: string; path?: string }): Promise<BrowserState | null>
pi.browser.action(input: { action: "back" | "forward" | "reload" | "stop" }): Promise<void>
pi.browser.setBounds(hole: { x: number; y: number; width: number; height: number }): Promise<unknown>
pi.browser.setVisible(visible: boolean | { visible: boolean }): Promise<void>
pi.browser.listTabs(): Promise<BrowserTabInfo[]>
pi.browser.selectTab(tabId: string): Promise<BrowserState>
pi.browser.getState(): Promise<BrowserState | null>
pi.browser.openExternal(): Promise<void>
pi.browser.snapshot(): Promise<{ tree: string; url: string; title: string }>
pi.browser.screenshot(input?: { fullPage?: boolean }): Promise<{ mimeType: string; data: string; path?: string }>
pi.browser.click(input: { uid: string }): Promise<void>
pi.browser.fill(input: { uid: string; text: string }): Promise<void>
pi.browser.evaluate(input: { expression: string }): Promise<unknown>
pi.browser.console(input?: { limit?: number }): Promise<{ messages: unknown[] }>
pi.browser.cdp(input: { method: string; params?: unknown }): Promise<unknown>
```

The additive tab methods require the existing browser.cdp grant and trusted
calling conversation. BrowserTabInfo contains tabId, title, url, active,
selected and available. List never loads a page; select binds only a live loaded
guest without activating or navigating it. User tab switches do not redirect the
Agent. Closed/evicted targets stop rather than selecting a replacement. See
[tab selection ADR](../../adr/browser-conversation-tab-selection.md).

A timed-out guest remains unavailable until a new navigation succeeds. A manual
reload can recover the same guest without reselection. Only a matching main-frame
start, commit and load can recover it through passive observation; stale events,
subframes, stopped loads and Chromium error documents do not qualify. Passive
observation does not indicate agent activity. Snapshot handles expire on navigation
or disconnect; late snapshots cannot replace a newer handle set.
Downloads restore only the retained document's prior readiness: a same-guest
URL-chain confirmation and the matching Document request's `net::ERR_ABORTED`
are both required. Confirmation received before abort cannot retire a live loader
or clear a prior failure. During observer initialization, confirmations replay
in order with protocol events; a successor navigation retires the old candidate.

The guest uses `persist:work-browser` in a host-managed webview or native WebContentsView.
`setBounds` is content-relative to the calling plugin view and is clamped so
the guest cannot cover chat/composer. `cdp` is deny-by-default; cookie,
storage, target, and network-interception methods fail with
`PERMISSION_DENIED`. Session identity for agent calls comes from the in-flight
`plugins.execute` `sessionId`, not from plugin arguments (D333 / ADR 0170).

The AI-control tab indicator and page cursor start on trusted browser work and
remain across calls in the same identified Agent turn, including recoverable
script errors. The matching turn end or stop clears them; closing the page or
host also releases them. Standalone calls without a turn id remain call-scoped.
Retained visibility grants no input authority and does not imply that the
pointer is moving. Debugger connection and REPL retention alone show no badge.

Ordinary browser actions use the Console domain for buffered log messages.
They do not subscribe to Runtime events, including during evaluation. An
explicit `pi.browser.cdp` request for `Runtime.enable` opts the target into
those events until the debugger disconnects.

Browser automation must preserve the user's keyboard focus, including when
the agent's own page is visible beside the composer. `fill` writes directly
to the resolved element and dispatches input/change without calling DOM focus.
Foreground protocol input is allowed only when the owner window and guest
already have user focus; visibility alone grants no focus capability. Owned
native guests without focus use target-local emulation. Owned webviews without
focus support targeted fill, synthetic activation and eligible DOM mouse gestures.
Synthetic gestures do not guarantee CSS hover, native drag/drop, text selection
or acceptance by pages requiring trusted events. Dedicated hover, raw keyboard
input and bring-to-front fail with `BROWSER_INPUT_FOCUS_FAILED`. Never restore
focus after an operation by stealing it back from a newer user selection.

`getHistory` returns newest-first entries explicitly recorded by the host, with
text and images interleaved in capture order. Content written through
`writeText` and content supplied by the Composer's user-initiated `paste` event
are recorded; the host does not poll or reread the OS clipboard in the
background. Consecutive identical content is collapsed and refreshes its
timestamp. History is in-memory only and is bounded to 30 days, 500 entries,
and 256 MiB total payload; individual entries are limited to 100 KiB of UTF-8
text or 50 MiB of image bytes. Images are returned as PNG bytes with their
pixel dimensions. A copy that is never pasted is intentionally not captured.

### services (requires `background.service`)
```ts
pi.services.register(service: {
 id: string // must match a contributes.services[].id
 start: (ctx: { log: (msg: string) => void }) => Promise<void> | void
 stop?: () => Promise<void> | void
}): void

pi.services.unregister(id: string): Promise<void>
```

Registration is local bookkeeping: it records the handlers so the broker can
call them. The host calls `start` after `onLoad` and `stop` before unload, and
restarts a crashed plugin per [05-plugin-lifecycle.md](05-plugin-lifecycle.md).
`start` is idempotent within one process — a second start on an already-running
service is a no-op.

### bus (requires `bus.publish` / `bus.subscribe`)
```ts
pi.bus.publish(topic: string, payload?: unknown): Promise<void>
pi.bus.subscribe(
 pattern: string,
 handler: (message: PluginBusMessage) => void,
): Promise<() => Promise<void>> // resolves to unsubscribe
```

```ts
type PluginBusMessage = {
 topic: string
 from: string // publisher plugin id
 payload?: unknown
 at: string // ISO timestamp assigned by the host
}
```

`topic` must appear in `contributes.bus.publish`; `pattern` must appear in
`contributes.bus.subscribe`. A publisher is excluded from its own fan-out. Caps
and the threat model are in [04-plugin-security.md](04-plugin-security.md) §5.1.

### net
```ts
pi.net.getCapabilities(): Promise<PluginNetCapabilities>
pi.net.fetch(input: {
 url: string
 method?: string
 headers?: Record<string, string>
 body?: string
 bodyBase64?: string
 responseType?: "text" | "base64"
 timeoutMs?: number
 redirect?: "follow" | "manual" | "error"
 maxBytes?: number
 maxResponseBytes?: number
}): Promise<{ status: number; headers: Record<string, string>; bodyText: string; bodyBase64?: string; finalUrl: string }>
```

`net.getCapabilities` reports `fetchRedirectModes` (`follow`, `error`,
`manual`), `binaryResponseBody` (true) and `maxResponseBodyBytes`
(16 MiB for base64 responses). Process plugins call `pi.net.getCapabilities()`;
panels call `invoke("net.getCapabilities")` and receive the same contract.
The panel channel is reserved and handled by the host, not by the plugin's
`onPanelInvoke`. Both queries make no network request and neither require nor
grant `net.fetch`. Fetch permissions, egress policy and domain allowlists
remain enforced independently. Queries still require a live, loaded plugin.

Every request omits ambient Electron session credentials and bypasses the shared
HTTP cache. Explicit Cookie or Authorization headers remain supported; session
cookies cannot replace them, and response cookies are not saved in the session.
The existing Chromium proxy configuration is unchanged. Plugins must not assume
that this API borrows their host browser's login state.

The default 15000ms timeout covers all hops and reading the whole body. timeoutMs
must be a positive integer no greater than 2147483647. maxResponseBytes and its
compatible alias maxBytes are optional positive safe integer limits on decoded
response-stream bytes. Each supplied limit is validated; the smaller wins.
Overflow cancels the stream and rejects with LIMIT_EXCEEDED without returning
a partial body. Omitting both preserves unbounded response behavior in text mode.

For arbitrary bytes, supply bodyBase64 instead of body and select
responseType: "base64". bodyBase64 must be canonical standard padded Base64
(no whitespace or URL-safe alphabet); it is mutually exclusive with body even
when either value is empty. Invalid types, encodings or modes reject with
INVALID_ARGUMENT before transport. Binary requests are capped at 16 MiB of
decoded bytes, checked before allocating the decoded body. Binary responses
have a 16 MiB ceiling even without either response-size alias; a smaller supplied
limit takes precedence and cannot raise the ceiling. Exceeding either cap rejects with
LIMIT_EXCEEDED. Response limits count decompressed stream bytes before Base64
encoding, not Base64 characters.

The default responseType is "text": bodyText retains its UTF-8 behavior and
bodyBase64 is absent. In base64 mode, bodyText is the empty string and
bodyBase64 is always a string, including "" for an empty body. This retains
existing source and runtime compatibility for text callers. The host does not
infer content type or build multipart forms. Binary callers must require a
compatible host before sending and check for a string bodyBase64 result: older
hosts ignore these fields. Missing binary support must not trigger a text
reinterpretation or automatic retry. See
[the binary body ADR](../../adr/plugin-http-binary-bodies.md).

The default redirect mode is follow, limited to five 301/302/303/307/308 hops.
Every destination is checked against the domain allowlist. manual returns the
3xx response; error rejects before issuing a redirect request. URL-embedded
credentials and HTTPS-to-HTTP downgrades are rejected. Origin changes permanently
remove Cookie, Cookie2, Authorization and Proxy-Authorization from the remaining
chain. For 301/302 POST or 303 non-GET/HEAD requests, the method becomes GET and
the body and body-specific headers are removed. 307/308 retain method and body.
finalUrl is the effective URL tracked by the broker, including in manual mode.

`fetch` answers with the upstream response unchanged — `status`, `headers`, and
the selected body representation — so a `429` is data your plugin can read, `Retry-After` included,
rather than an error the host hides. The host does not retry, throttle, or
re-issue the request: retry and backoff after a `429` are your plugin's own
policy, and the response headers are the only backoff signal you get. A failed
call (`status >= 400`) is audited as `ok: false`, together with the
`retryAfter` it advertised when the response states one (§7).

```ts
pi.net.websocket.connect(input: {
  url: string
  headers?: Record<string, string>
  protocols?: string[]
  timeoutMs?: number
}): Promise<{ socketId: string }>

pi.net.websocket.send(input: { socketId: string; data: string | Uint8Array }): Promise<void>
pi.net.websocket.close(input: { socketId: string; code?: number; reason?: string }): Promise<void>
```

Requires `net.websocket`. `connect` is confined to `manifest.net.domains`
exactly like `fetch`, and `connect` / `close` are audited. Frames arrive as host
events: `net:websocket:open`, `net:websocket:message`, `net:websocket:close`,
`net:websocket:error`, each carrying the owning `socketId`, subscribed to with
`pi.events.on`. Only the owning plugin receives them.

The host owns the socket, so a plugin cannot exceed four sockets, send or
receive a frame above 1 MiB, or queue more than 4 MiB of unsent data; each of
those is refused (`LIMIT_EXCEEDED`) or closes the connection rather than growing
the host's memory. A connect carries `headers` and `protocols`, so an endpoint
that authenticates per connection works without exposing the credential to
plugin code. Refusals name the reason: `INVALID_ARGUMENT` for a non-`ws(s)` URL
or a malformed protocol token, `TIMEOUT` when the handshake does not finish,
`CONNECT_FAILED` when it fails, `NOT_FOUND` for a socket this plugin does not
hold, and `PERMISSION_DENIED` when the host is not in the allowlist.

### desktop control (requires `desktop.control`)

```ts
pi.desktop.listOperations(): Promise<Array<{
  id: string
  description: string
  risk: "read" | "write" | "dangerous"
}>>

pi.desktop.invoke(input: {
  operation: string
  args?: unknown[]
  confirm?: boolean
}): Promise<unknown>
```

The reviewed catalog includes `session/open(sessionId)` for a plugin UI to
open an existing durable session. Plugin-originated `session/create` and
`agent/prompt` calls refresh session state without changing the active
renderer session; `session/open` is explicit navigation.

Hosts reporting `sessionOpenActivatesWindow: true` also reveal and focus the
main window when `session/open` succeeds from a trusted click or keyboard
interaction in the plugin's panel. The host records the gesture in the
isolated preload; plugin arguments cannot claim it. A short-lived, instance-bound
host token can carry that interaction through the panel's process callback.
Call the bridge during the interaction rather than from a later timer.
Background plugin calls, agent tools, external MCP calls and synthetic DOM
events remain focus-neutral; their existing session navigation events are
unchanged. Invalid or failed opens never activate the window. If revealing
the main window fails, the host logs the error and still delivers navigation.
The gesture changes only focus behavior, not permissions or native consent.
Standalone scripted form submission does not grant interaction authority.
Unloading or replacing a plugin revokes pending window activation, including
while the session-open backend is awaiting a result.

This is the first-party plugin gateway to the reviewed operation catalog shared
with the opt-in local MCP control plane (ADR 0203 / D370). The two catalogs
differ only for operations marked plugin-only: the six
`session/collaboration/*` operations are callable through this gateway but are
deliberately absent from the MCP-visible catalog (`tools/list`,
`pi_control_describe`, and the `asterdesk_invoke` enum), because they require
an authenticated plugin invocation context and no renderer mutation channel
exists for them. The returned catalog omits Electron channel names and the
plugin never receives the MCP bearer token. Invocation reuses the controller,
IPC handler, lifecycle checks, completion event, and audit boundary; a plugin
cannot reach arbitrary Electron IPC.

Session reads also obey the plugin's current activation scope. A project-scoped
plugin receives only authorized sessions from `session/list`; targeted
`session/get`, `session/listRevisions`, and `session/getScratchPath` reads
outside that scope fail with `PERMISSION_DENIED`. Authorization uses Host-owned
durable session project metadata, not the active window or live runtime map,
so the same rules apply to closed sessions and after restart. A session without
a project is not visible to a project-scoped plugin. Global plugins retain
existing access. Missing ownership information never widens restricted access;
changes to scope or cancellation during an asynchronous read are checked before
the result is returned. This restriction does not redefine mutations or other
desktop capabilities. List authorization uses one coherent durable ownership
snapshot rather than accumulating per-row lookups across project moves.

A `dangerous` operation (session delete, permission-mode change, tool
approval) needs two answers. `confirm: true` is the plugin's acknowledgement
and is required first (`CONFIRMATION_REQUIRED` otherwise). The host then asks
the user in a native dialog that names the catalog operation id, its catalog
description, and an argument preview; the dialog never shows plugin- or
model-authored text, so a prompt-injected transcript cannot relabel
`session/delete` as something benign. A dismissed dialog, a declined dialog,
or a host without a dialog service all fail with `PERMISSION_DENIED` before
the controller is reached. Calls are logged with the plugin id, operation,
risk, and result status; argument values are not copied into the audit entry.

### microphone panels (requires `ui.microphone`)

An isolated panel may request microphone audio through the browser media API
only when the manifest declares and the user grants `ui.microphone`:

```ts
navigator.mediaDevices.getUserMedia({ audio: true })
```

The host permission handler allows the `media` permission for that panel and
continues to deny camera and every other device permission. The plugin does
not receive a native microphone handle or a host secret; browser speech
recognition and speech synthesis remain page-owned. A panel should provide a
text fallback and announce permission or recognition failures through its
accessible status.

## Scenic Settings contribution

`contributes.scenicThemes` is a declarative presentation contribution, not a
plugin page API. It provides localized card metadata for same-plugin themes and
declared preview assets. The host owns the Settings DOM, styles, selection,
focus behavior, slider draft, and Apply action. The plugin receives no Settings
bridge, renderer DOM access, arbitrary CSS, JavaScript, navigation, or actions.

The host persists Apply through the existing typed theme-variable boundary and
only for the declared `--nexus-backdrop-blur` variable. `ui.panel` windows and
`contributes.views` retain their independent native-view implementation.

Theme assets declared for scenic cards may be package-relative, in which case
the host resolves them inside the installed plugin package before rewriting the
matching CSS `url()` or card preview to `plugin-asset:`. Absolute declared
assets retain the external-path route. Neither route grants a plugin arbitrary
filesystem access (ADR 0288).

### audio (requires `audio.capture.background` / `audio.playback.background`)

**Callable, but the device backend is not implemented in this branch.**
`pi.audio` is present in the plugin host process and exposes exactly the ten
methods below. Each one keeps its permission requirement: the six capture
methods (`getInputDevices`, `openInput`, `closeInput`, `getCaptureState`,
`onInputFrame`, `offInputFrame`) require `audio.capture.background` and the
four playback methods (`openOutput`, `writeOutput`, `stopOutput`,
`closeOutput`) require `audio.playback.background`. Without the grant the call
is refused with `PERMISSION_DENIED` and audited under the permission name,
exactly like every other gated API. With the grant the host still has no device
backend, so every call is answered with a coded `UNSUPPORTED` refusal: the
message is `host api not available: audio.<method>` and the audit entry is
`{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }`. The eight
asynchronous methods reject with that error; `onInputFrame` / `offInputFrame`
are synchronous registration helpers that cannot reject, so they throw an
`Error` carrying the same `code: "UNSUPPORTED"` instead of registering a
handler that could never fire. Nothing touches a device and no frame is ever
produced. `onInputFrame` registers a callback — it is not an event name — and
the frame shape is `PluginAudioInputFrame` in
`packages/plugin-sdk/src/index.ts`. When the device service lands, the
permission and this surface stay as they are and only the refusal is replaced
by real behaviour: the host owns the device, a plugin exchanges PCM16 frames
and never receives a device handle, `MediaStream`, OS device path, or Node
stream, one input stream per plugin is allowed, and disable, unload, or crash
stops capture and drops queued playback.

```ts
pi.audio.getInputDevices(): Promise<PluginAudioInputDevice[]>
pi.audio.openInput(options?: PluginAudioOpenInputOptions): Promise<PluginAudioInputSession>
pi.audio.closeInput(streamId: string): Promise<void>
pi.audio.getCaptureState(): Promise<PluginAudioCaptureState>
pi.audio.onInputFrame(handler: (frame: PluginAudioInputFrame) => void): void
pi.audio.offInputFrame(handler: (frame: PluginAudioInputFrame) => void): void
pi.audio.openOutput(options: PluginAudioOpenOutputOptions): Promise<PluginAudioOutputSession>
pi.audio.writeOutput(input: { streamId: string; data: Uint8Array }): Promise<void>
pi.audio.stopOutput(streamId: string): Promise<void>
pi.audio.closeOutput(streamId: string): Promise<void>
```

### keyboard (requires `keyboard.globalShortcut`)

```ts
pi.keyboard.registerGlobalShortcut(input: {
  id: string
  accelerator: string
  command: string
}): Promise<PluginGlobalShortcut>

pi.keyboard.unregisterGlobalShortcut(id: string): Promise<void>
pi.keyboard.listGlobalShortcuts(): Promise<PluginGlobalShortcut[]>

type PluginGlobalShortcut = {
  id: string
  accelerator: string
  command: string
  registered: boolean
  error?: string
}
```

The host, not the plugin, owns Electron's `globalShortcut`. A plugin maps an
accelerator to one of its own commands, and the host registers, conflict-checks,
triggers, and releases it; no keyboard hook, `before-input-event`, raw input
device, or key event stream is ever exposed, and a trigger runs exactly one
command belonging to that plugin.

`command` must already be registered by the calling plugin; anything else fails
`INVALID_ARGUMENT`. An accelerator reserved by the operating system, one
AsterDesk itself currently spends (by default `Alt+Space` opens the plugin
launcher and `Alt+Shift+W` shows or hides the window; once the user rebinds one of
them, the freed accelerator is available again), or one held by another plugin
is refused rather than taken over, and a refused re-registration leaves the
previous binding in place.
Refusals are returned, not thrown: `registerGlobalShortcut` resolves with
`registered: false` and an `error` of `SHORTCUT_CONFLICT`, `SHORTCUT_UNAVAILABLE`
(platform refusal), `INVALID_ACCELERATOR`, or `LIMIT_EXCEEDED` (at most 8
entries per plugin). `UNSUPPORTED` and `INVALID_ARGUMENT` are thrown.
Registering an `id` again replaces that entry's accelerator.

Every `contributes.globalShortcuts` entry that declares a `default` is
registered by the host after the plugin's load, but only when its command
actually registered; an entry without a `default` waits for a
`registerGlobalShortcut` call. `unregisterGlobalShortcut` drops one entry and
does nothing for an unknown id; `listGlobalShortcuts` lists what the host
currently holds for the calling plugin. Everything is released on disable,
unload, and crash, and register / unregister are audited.

## 4. Error model

```ts
type PluginApiError = {
 code:
 | "PERMISSION_DENIED"
 | "NOT_FOUND"
 | "INVALID_ARGUMENT"
 | "TIMEOUT"
 | "UNSUPPORTED"
 | "LIMIT_EXCEEDED" // a per-plugin cap is full (e.g. bus subscriptions)
 | "RATE_LIMITED" // a rolling window is exhausted (e.g. bus publishes)
 | "CONFIRMATION_REQUIRED" // a dangerous desktop operation without confirm: true
 | "INTERNAL"
 message: string
}
```

All API failures throw an error carrying a `code`.

## 5. Events (host -> plugin)

```ts
pi.events.on(event, handler)
pi.events.off(event, handler)
```

The host pushes events to the plugin process as one-way frames. `pi.events`
is not a separate channel: it is an alias over the same per-plugin bus stream
that `pi.bus.subscribe` consumes (`plugin-host-process.mjs`), so an `on`
handler sees every frame the host delivers to this plugin and nothing else.
Delivered today:

- `session:turnStarted` — `{ sessionId, turnId }` after durable turn admission,
  including automation, continuation and approved plans. This does not mean
  the model ran or the turn succeeded.
- `session:userMessagePersisted` — `{ sessionId, turnId, messageId }` after a
  new direct prompt is committed and before dispatch. The optional
  `session.appendMessage` success field `insertedUserMessageId` is the canonical
  ID, including collision remaps. No event for missing receipts, failed writes,
  duplicate appends, edits, collaboration, scheduled runs or control prompts.
  Both signals are best effort, process-only, require `session.observe` and use
  the bound session project at delivery. Unknown scopes drop; no replay. The
  existing `session:turnEnded` contract is unchanged.
- `bus.message` — a bus delivery, with the `PluginBusMessage` as the single
  argument. `pi.bus.subscribe` is the normal way to receive these; `events.on`
  sees the raw stream of every subscription the plugin holds.
- `workspace:changed` — payload is the `workspace.get()` object or `null`,
  sent when the cached workspace path changes: the primary `path` and `name`,
  plus `projectId` and `roots` when the folder belongs to a project group
  (ADR 0263). The first workspace of a run may arrive once without the folders
  and repeat once with them, because the group records are read after that
  first push.
- `plugin:settingsChanged` is delivered after edits from the generated Plugins
  settings UI.
- `appearance:changed` — payload is `PluginAppearance`, sent whenever the app
  palette or language changes, so a plugin process can relabel live the same way
  an open panel does (ADR 0280).
- `session:modelChanged` — `{ sessionId, modelKey, thinkingLevel }`, sent after
  a successful `session.configure` that changes provider, model, or thinking
  level.
- `session:turnEnded` — payload is
  `{ sessionId: string; turnId: string; reason: "completed" | "aborted" | "error" }`,
  sent once per host turn at the end of its teardown, after the durable
  `session.endTurn` attempt. A turn is the one `session.beginTurn` created: a
  user submission, an approved plan execution, or a scheduled run, and a queued
  item that never started produces no event. `completed`, `aborted`, and
  `error` are the three terminal reasons. The event carries the `turnId` the
  terminal runtime event identified, not whichever turn happens to be active,
  so a late event from an earlier turn cannot settle a newer one. Delivery is
  fire-and-forget: there is no ack and no replay, so a plugin that is alive and
  subscribed receives it once, and a delivery that races a plugin crash,
  reload, or host quit is not guaranteed. Receiving it does **not** mean every
  in-flight tool of that turn has exited — late results can still arrive — so a
  plugin must serialise or otherwise scope its cleanup by `turnId`. The event
  also needs no new permission: it travels on the existing event channel, and
  subscribing to an unknown event name does not error. No published host emits it
  yet — 0.14.8 does not include it — so a plugin that depends on it must require
  the release that actually ships it rather than assume 0.14.7 or 0.14.8.

A throwing handler is logged and does not affect other listeners or the plugin.

Planned events:
- `session:activated`

## 6. Panel bridge API

The Panel UI does not get the full `pi` directly; instead:

```ts
window.pluginBridge.invoke(channel, payload?)
window.pluginBridge.on(event, handler)
```

The editing channels `view.setLayout`, `view.setPlacement`, and
`view.captureRegion` are Main-owned, sender/context checked operations. See
[editing surfaces](plugin-editing-surfaces.md) for layout, backend limitations,
gesture requirements, and crop bounds.

Detached `ui.panel` windows and `contributes.views` share the same bridge,
permission checks and preload. Both work panel tabs (ADR 0104) and sidebar
pages have no window controls or drag band. Their `--pi-plugin-titlebar-height`
is `0px` rather than `46px`.

Detached panel pages using the current chrome contract declare
`<meta name="pi-plugin-chrome" content="v2">` and use the published variable
for normal-flow top spacing. The host preserves that page-owned spacing. A
page without the marker remains supported through the legacy additive offset.

### 6.1 Floating widgets

A manifest may declare `"ui": { "shape": "widget" }`. The panel then opens as a
floating widget: the same sandboxed, permission-gated page in a transparent,
frameless window with no 46px drag band, no control capsule, and no rectangular
native shadow. The page owns its whole rectangle and normally paints a
silhouette smaller than it — a round orb, for instance — so the host must not
draw a frame around that silhouette.

- `--pi-plugin-titlebar-height` is `0px`, and the legacy additive top offset is
  not applied either, whatever chrome marker the page declares.
- The placement is published before page scripts run as
  `document.documentElement.dataset.piPluginPanelShape`: `panel`, `widget`, or
  `view`.
- Dragging uses a whole-window drag map: empty space moves the window, while
  standard controls (`button`, `input`, `a`, `[tabindex]`, …) and every element
  marked `data-pi-plugin-no-drag` stay clickable.
- A widget has no capsule, so the host owns an equivalent menu behind the
  surface's own context menu: close, minimize, and always on top. A plugin may
  still close its own widget through `ui.closePanel()`.
- `ui.width` / `ui.height` are honoured down to 120×120 (a panel's minimum stays
  360×280). `ui.alwaysOnTop` pins a widget above other windows, and
  `ui.resizable` defaults to `false` for a widget and `true` for a panel.
- Nothing else changes: same preload, same `pluginBridge` channels, same
  permission gate, same session partition and egress policy.

### Sidebar pages

Set `placement: "sidebar"` on a [view](02-plugin-manifest-schema.md), for
example `{ "id": "reports", "title": "Reports", "entry": "reports.html", "placement": "sidebar", "scope": "project" }`.
The host lists these entries after the built-in sidebar destinations, in view
order. Only `workPanel` views (including those without `placement`) appear in
the work panel. Both placements require a loaded plugin, a granted `ui.view`,
activation in the current project and an existing HTML entry.

Selecting an entry opens a standalone page in the center, hiding the work
panel without replacing its tabs or changing the active conversation. Back
and Forward distinguish pages by `ref` (`<pluginId>/<viewId>`), not title.
Selecting the current entry again goes back. If a view leaves the sidebar
catalog, the host removes its history entries and returns to the conversation
if that page was active.

The host opens a `global` sidebar page without a session ID, even during a
chat. A `project` or `session` page without the required local project or
conversation shows a prompt instead of opening a different instance. The
same sandboxed native view, per-plugin storage partition and network rules
apply. The host hides the view behind blocking overlays. Sidebar pages never
receive transcript selections or `view:open`; `pluginViewOpen` rejects a
nonblank `location` with `INVALID_ARGUMENT`. No new bridge method is needed.

### Docked view instances

For either placement, `contributes.views[].scope` determines when the
host reuses a live page, including its scroll position and unsaved form input:

- `global` (default): reuse one page wherever the plugin is active.
- `project`: share a page across conversations in the same project.
- `session`: keep a separate page for each local conversation.

For a scoped view, Electron Main resolves the local session and its project
with `session.get` (`summaryOnly: true`). Without a session, a `project` view
uses the current workspace. A projectless session does not inherit that
workspace. Missing or invalid required context blocks the open instead of
showing another page.

All instances count toward one limit of four live plugin pages. The host
evicts the least recently used hidden page first. Returning after eviction
loads a fresh page. Moving or deleting a session discards its session pages;
deleting a project discards both its project pages and associated session pages.

[View scope](../../adr/plugin-view-scope.md) changes only in-memory page reuse.
It does not split plugin storage, add bridge calls or permissions, or pass a
project path or session ID to the plugin through the URL or events. Detached
`ui.panel` windows and the built-in `pi.browser` tab lifecycle are unchanged.

A work panel view receives its initial `location` in the entry URL's
`piViewOpen` query parameter. A new location during initial loading can
restart that load. Once loaded, the page receives `view:open` with
`{ path: string }` instead of reloading. The plugin interprets the value;
the built-in browser keeps its own navigation channel.

### Reveal a work panel view

Call `await pi.ui.revealView({ viewId: "diff", location: "src/main.ts" })`
from the plugin process or `await window.pluginBridge.invoke("ui.revealView", { viewId: "diff", location: "src/main.ts" })`
from a panel. Both ask the host to open or focus the caller's tab in the
current local session. The host requires `ui.view` and activation in the
current project. Neither entry point needs a new permission or `renderer.extension`.

- `viewId` names a view in the caller's `contributes.views`. Only `workPanel`
  views (including omitted placement) count. With exactly one, you may call
  `pi.ui.revealView()`. A `sidebar` page is never a target.
- `sessionId` defaults to the current local session. Pass the original ID
  after asynchronous work to reject a stale request. The host rejects a
  mismatch or missing local session and never switches conversations.
- `location` is optional. The host trims it and rejects more than 8192 UTF-16
  code units. A blank value only requests focus. Each nonempty reveal to a
  loaded page sends `view:open`, even when the location repeats.

The host-owned preload forwards only fixed channels to the plugin runtime:

| Channel | Required permission |
|---|---|
| `ui.showToast`, `ui.closePanel` | None beyond the loaded panel |
| `ui.revealView` | `ui.view` and activation in the current project |
| `ui.notify` | `notify` |
| `ui.getNotificationPermission`, `ui.requestNotificationPermission`, `ui.showNativeNotification` | `notify` |
| `plugin.getSettings`, `workspace.get`, `app.getAppearance` | None |
| `app.setTheme`, `themes.upsert`, `themes.remove`, `themes.list` | `ui.theme` |
| `wallpapers.list`, `wallpapers.select`, `wallpapers.clear` | `ui.wallpaper` |
| `models.list` | `models.list` |
| `fs.readText`, `fs.stat`, `fs.readRange`, `fs.readPreview`, `fs.openDefault`, `fs.reveal`, `fs.glob`, `fs.list` | `fs.read` |
| `fs.writeText` | `fs.write` |
| `clipboard.readText`, `clipboard.getHistory` | `clipboard.read` |
| `clipboard.writeText` | `clipboard.write` |
| `shell.openExternal` | `shell.openExternal` |
| `net.fetch` | `net.fetch` |

`plugin.setSettings`, `fs.remove`, and arbitrary Electron IPC are not exposed. A
channel the host does not implement itself is forwarded to the plugin's
`onPanelInvoke(channel, payload)`, so a plugin may define its own panel ↔ main
channels; a plugin that exports no `onPanelInvoke` gets `UNSUPPORTED` from its own
process. The host-supported channels include `skill.list`, `skill.read`,
`skill.create`, `skill.update`, `skill.remove`, and `skill.setEnabled`.

### Panel events (host -> panel)

`window.pluginBridge.on(event, handler)` receives host-pushed events. The host
sends events to detached windows and both view placements unless noted below.
Delivered today:

- `appearance:changed` — payload is the `PluginAppearance` above, sent whenever
  the app's palette or language changes, so a panel can restyle and relabel live.
- `workspace:changed` — payload is the `workspace.get()` object or `null`,
  sent when the open project changes: the primary `path` and `name`, plus
  `projectId` and `roots` when the folder belongs to a project group
  (ADR 0263).
- `view:open` (docked work-panel views only; a detached `ui.panel` window never
  receives it) — payload is `{ path: string }`, the location the host asked this
  view to show. A view created with a location already carried it in its entry
  URL; this event delivers a later one.
- `launcher:payload` (chosen detached panel only) signals new
  [launcher input](#launcher-triggers) without carrying the text.
- `view:selection` (chosen docked view only) - a [transcript selection](#transcript-selections)
  sent by the user, not a location change.
- `session:turnEnded` — the same payload as the plugin-process event in §5,
  sent when a host turn reaches a terminal state.

### Launcher triggers

Declare `contributes.launcherTriggers` in the [manifest](02-plugin-manifest-schema.md),
for example `{ "id": "issue", "pattern": "#[0-9]+", "title": "Open issue" }`
as one entry. The global launcher checks enabled, ready panels locally.
For each plugin, the first pattern matching the entire trimmed query wins.
Blank input and text longer than 256 UTF-16 code units never trigger a match.
Matches rank ahead of ordinary name results. Typing or confirming IME
composition sends nothing. Only Enter or a click on a matching row sends
input to that panel.

Call `window.pluginBridge.consumeLauncherPayload()` synchronously, even in the
initial page script. It returns `LauncherPayload = { triggerId: string; payload: string }`
once, then `null` until another launch. The payload is the full trimmed text,
not a capture group. An already open panel gets a `launcher:payload` signal
with no data. Use the same reader in both cases:

```js
function readInput() {
  const input = window.pluginBridge.consumeLauncherPayload();
  if (input?.triggerId === "issue") {
    document.querySelector("#issue").textContent = input.payload;
  }
}
window.pluginBridge.on("launcher:payload", readInput);
readInput();
```

Only the latest unread input is held in memory per panel. An ordinary open,
navigation or close clears it. The host never puts the query in the panel URL,
launcher history or pins.

### Transcript selections

Set `acceptsTranscriptSelection: true` on a `workPanel` view to
let users send an excerpt to that view. In the current local desktop chat,
the user must select nonblank text within a single message, right-click and
choose the view by its localized title and icon. The selection must be under
64 KiB (65,536 bytes) in UTF-8. Selecting text, opening the menu or opening
the view normally sends nothing.

The host opens or focuses the [usual view instance](#docked-view-instances)
for its `global`, `project` or `session` scope. Only that page receives
`view:selection`, with one argument of SDK type
`PluginViewSelection = { sessionId: string; text: string }`. Register the
listener during page initialization. Treat the excerpt as plain text:

```js
window.pluginBridge.on("view:selection", ({ text }) => {
  document.querySelector("#excerpt").textContent = text;
});
```

While the page loads, the host keeps only the latest pending selection in
memory. Switching away discards it, even if the same page is reused later.
After load the host rechecks the active session, `ui.view` grant and project
activation before sending the event once. It drops stale or unauthorized
selections. Neither field goes into `location`, `piViewOpen` or the page URL.
The host never persists the selection or replays it on reload.

## 7. Call auditing

Any of the following calls must be logged for audit:

- fs.writeText
- fs.stat, fs.readRange, fs.remove, fs.requestDirectory, and every refused fs call (with its path and
  `errorCode`), plus each consent answer and why it was asked (`scope` / `rate`)
- fs.openDefault (with its root-relative path and whether the OS open succeeded)
- fs.reveal (with its root-relative path and whether the file manager reveal succeeded)
- fs.readPreview (with its root-relative path and classified `kind`)
- execute after agent.registerTool (including tools discovered from a plugin's
  MCP servers)
- net.fetch
- shell.openExternal
- clipboard.read/write (may be sampled)
- clipboard.getHistory (with the returned entry count)
- bus.publish / bus.subscribe / bus.unsubscribe (with the topic and fan-out size)
- browser.navigate / evaluate / cdp / openExternal
- service start / stop / restart
- models.list (returned row count)
- session.getLlmContext (session id, message count, truncated flag — never transcript text)
- agent.complete (model key, sizes, usage — never prompt or completion text)

Log fields:
- pluginId
- api
- ts
- sessionId?
- ok / errorCode
- status / retryAfter (`net.fetch`: the upstream status of a completed call, and
  for a failed one the `Retry-After` it stated — never the header set or body)

## 8. Versioning strategy

- The API surface is managed by `apiVersion`
- MVP `apiVersion = 1`
- A deprecated API is retained for at least one major version cycle


## 9. Implementation status

The desktop plugin runtime now implements the MVP host API surface used by local and marketplace plugins:

- `app.*`, `plugin.*`, `commands.*`, `ui.*`, `workspace.*`
- `fs.readText` / `fs.stat` / `fs.readRange` / `fs.readPreview` / `fs.openDefault` / `fs.reveal` /
  `fs.writeText` / `fs.glob` / `fs.list` / `fs.remove` / `fs.requestDirectory`,
  bounded by `manifest.fs` (ADR 0088)
- `agent.registerTool` / `unregisterTool` / `agent.complete`
- `speech.registerAdapter` / `unregisterAdapter` (`speech.adapter.register`)
- `models.list`, `session.getLlmContext`
- `clipboard.*`, `shell.openExternal`, `net.fetch`
- `browser.*` (guest CDP; `browser.cdp`)
- `services.register` / `unregister`, `bus.publish` / `subscribe`, `events.on` / `off`
- `keyboard.registerGlobalShortcut` / `unregisterGlobalShortcut` / `listGlobalShortcuts`
  (`keyboard.globalShortcut`; the host owns Electron `globalShortcut`)
- `net.websocket.connect` / `send` / `close` (`net.websocket`; host-owned
  sockets, allowlist-confined, bounded, released with the plugin)
- `wallpapers.register` / `list` / `select` / `clear` (`ui.wallpaper`; the host
  validates registered roots and owns renderer resource delivery)

`pi.audio.*` is present in the plugin host process and callable: all ten
methods are gated by `audio.capture.background` / `audio.playback.background`,
and this branch ships no device backend, so an authorized call is answered with
a coded `UNSUPPORTED` refusal under the method's own audit entry
(`audio.<method>`, `ok: false`); `onInputFrame` / `offInputFrame` throw the same
code synchronously because they cannot reject. No device is opened.

Native plugin notifications use the Electron main-process notification surface;
they do not create durable rows in the task notification inbox and do not
activate a session on click.

Declarative contributions have no `pi.*` counterpart on purpose: skills, themes,
and MCP servers are read from the manifest by the host, so a plugin cannot add
one at runtime.

All high-risk entry points assert declared+granted permissions and emit audit log lines.
Plugin panels no longer receive the full `pi` object; they use `window.pluginBridge.invoke`.

The bundled `pi.wallpaper-engine` panel discovers four canonical local Workshop
types (`scene`, `video`, `image`, and `web`) and registers an allowlisted catalog
through `ui.wallpaper`. The panel filters by All or one type and reports a count
for each category. Its responsive selector shows multiple cards per row,
contains long titles inside their cards, and follows `app.getAppearance` plus
`appearance:changed` for light and dark palettes. Catalog and preview support
covers all four types. Live background support covers images, videos, and scene
wallpapers. Video resources use single HTTP byte-range responses so Chromium
can start, seek, and loop without loading the entire file. Scene projects run
inside the host-owned, isolated WebWallGL frame and replace their Workshop
preview only after producing a live frame. Lit scene layers sample Wallpaper
Engine RG88 normal maps instead of treating every surface as a flat plane, so
cursor-driven point lights preserve authored shading rather than washing out
the full image. Web wallpaper execution remains a
separate sandboxed-renderer stage. Selecting a supported live entry changes the
single host-rendered background surface; the plugin never receives a raw
renderer or Electron handle.

The bundled panel persists one global display mode and attaches it to every
registered catalog item: Contain is the default and preserves the complete
frame without distortion; Cover preserves aspect ratio while cropping edges;
Center uses native pixels; Stretch fills the host surface and may distort.
Contain letterboxes with the dominant perimeter color sampled from the current
preview, falling back to the active theme surface; it does not add blurred
duplicate side imagery. Card titles reserve two lines even when the title uses
one, so every card in a grid row has the same height.

### Per-turn model context (`agent.modelContext`)

With `contributes.modelContext: true` and explicit `agent.modelContext` consent,
an enabled in-scope process plugin may export:

```ts
export async function onModelContext(
  input: { sessionId: string; turnId: string; projectId?: string; modelKey?: string },
  context: { signal: AbortSignal },
): Promise<{ text: string } | void> { /* bounded, low-trust supplemental text */ }
```

The first real model request captures at most eight eligible plugins, sorted by
ID. Each has 250 ms and 4,096 UTF-8 bytes; empty, malformed, failed and late
answers are ignored. Project IDs are currently omitted. Hooks receive no
messages, draft or paths. Later steps, retries and model changes reuse the same
accepted texts, filtering revoked permission/process/activation generations on
every request. A removed entry cannot reappear in the same turn.

Marked untrusted blocks are added only to the model-side copy of the current
turn's latest user message. History, system instructions, UI and subagents do
not change. Standalone `agent.complete`, native Pi, assistant coordination and
compaction requests are excluded. This permission does not imply transcript
access, `session.observe`, `agent.complete`, or any other grant. No cross-turn
session-context window is implemented by this interface.
