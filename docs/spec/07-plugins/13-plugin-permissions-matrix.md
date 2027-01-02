# 13. Plugin Permissions Matrix

The additive directory/Browser APIs reuse existing effective grants:
`session.getActiveDirectory()` requires workspace-root `fs.read` and selected
local-session project scope, not history access; it returns scratch metadata or
`null`. `fs.openInBrowser()` requires the same read resolver and an authorized
local HTML file, not `browser.cdp`. `browser.reveal()` requires `browser.cdp`,
retains calling-session ownership, and waits for the selected tab to be visible
without navigation or reload. None grants additional filesystem access.
## 1. Goals

Provide a permission–capability–risk–default-policy reference table for reuse by UI copy and validation.

## 2. Matrix

| Permission | Risk | Allowed API / capability | Default policy | Notes |
|---|---|---|---|---|
| `ui.panel` | low | Open the plugin panel | Granted at install | Needed by almost all UI plugins |
| `ui.view` | low | `contributes.views` open as work panel tabs or sidebar pages; `pi.ui.revealView` focuses an owned work panel tab; `ui.settingsView` / `pi.ui.openSettings` open a declared custom settings page | Granted at install | Same isolation as a panel window: sandboxed page, per-plugin partition, `net.domains` egress. Host settings entry is filtered by activation scope; no new permission is introduced |
| `ui.theme` | low | `contributes.themes` CSS is loaded and offered in Settings; runtime `pi.themes.upsert` / `remove` / `list` and `pi.app.setTheme` (ADR 0260) | Granted at install | CSS is sanitized by the host; it cannot script. Declared `assets` are served over the host's read-only `plugin-asset:` scheme. `setTheme` may only select a built-in preference or a currently registered plugin theme. There is no per-plugin theme count cap |
| `ui.window.appearance` | low | `contributes.windowAppearance` sets the native window background while one of the plugin's themes is selected | Granted at install | `#rrggbb` / `#rrggbbaa` only; applied per resolved palette and back to the host default once the theme is gone. macOS keeps vibrancy |
| `clipboard.read` | medium | `clipboard.readText`, `clipboard.getHistory` | Confirm on first use | May read sensitive information and retained clipboard history |
| `clipboard.write` | medium | `clipboard.writeText` | Confirm on first use | Prevents clipboard pollution |
| `notify` | low | `ui.notify`, `ui.getNotificationPermission`, `ui.requestNotificationPermission`, `ui.showNativeNotification` | Can be granted by default | Native delivery is OS-controlled; avoid notification-spam abuse |
| `fs.read` | medium | `fs.readText` / `fs.stat` / `fs.readRange` / `fs.readPreview` / `fs.openDefault` / `fs.reveal` / `fs.glob` / `fs.list` / `fs.requestDirectory` / dropped-file grant | Granted at install, bounded by `manifest.fs.read` | `fs.stat` and `fs.readRange` share the read gate; a dropped-file grant is one-file, read-only, memory-only, and gesture-bound; all file calls remain root- and deny-list-checked |
| `fs.write` | high | `fs.writeText` | Granted at install, bounded by `manifest.fs.write` | Scope is required; a whole-tree pattern fails validation. Out of scope asks the user |
| `fs.read` + `fs.write` (combined) | high | Process-only `fs.projectRoot` | Both effective grants, both modes rooted at `userSelected`, active-project scope | Independent per-load IDs, not ordinary path-scope expansion; [normative project-root contract](plugin-project-roots.md) |
| `fs.delete` | high | `fs.remove` | Granted at install, bounded by `manifest.fs.delete` | Two tiers (`own` / `scope`), always via the OS trash, non-recursive, rate-braked (§2B) |
| `fs.read.workspace` | medium | — | Downgraded on load to `fs.read` with a whole-tree scope | Legacy name; predates scopes |
| `fs.write.workspace` | high | — | Downgraded on load to `fs.write` with **no** scope | Legacy name; every write asks the user until the manifest declares scope |
| `fs.delete.workspace` | high | — | Downgraded on load to `fs.delete` with `own: true` | Legacy name; only the plugin's own output goes without asking |
| `agent.tool.register` | high | Register an agent tool | Confirm at install | Tool execution is audited separately |
| `agent.prompt.inject` | high | Inject a system prompt; activates `contributes.skills` | Deny by default / strong confirmation | Easily leads to behavior hijacking |
| `agent.extension` | high | Run `contributes.agentExtensions` modules inside the agent process | Explicit confirmation; local imports and development plugins only in v1.1 | Same access as the agent's own tools; the plugin sandbox does not apply (spec 16) |
| `provider.register` | high | `contributes.providers` become rows in the native provider list, owned by the plugin and refreshed from the manifest on load | Explicit confirmation; local imports and development plugins only in v1.1, matching `agent.extension` | Only discovery-only declarations allow user model/default selection; other plugin configuration edits, static model edits and deletion are refused (`PROVIDER_OWNED_BY_PLUGIN`); credentials stay in the Host secret store under the usual provider refs; `oauth` declarations are not enabled yet |
| `net.fetch` | high | `net.fetch` | Deny by default | Confined to `manifest.net.domains` unless `net.anyHost` is effectively granted (§2A) |
| `net.websocket` | high | `pi.net.websocket.connect` / `send` / `close` (host-owned sockets; at most 4 per plugin, 1 MiB frames) | Deny by default | Same effective egress grant as `net.fetch`; refused hosts never reach the transport, and sockets close on unload, disable or crash |
| `net.anyHost` | high | Lift domain allowlists for host-owned plugin egress | Explicit grant; declaration alone is insufficient | HTTP, WebSocket, remote MCP and embedded views retain operation permissions, protocol checks and cloud metadata blocking |
| `shell.openExternal` | medium | Open external link | Confirm on first use | Prevents phishing links |
| `mcp.server.local` | high | Spawn a `transport: "stdio"` MCP server declared in the manifest | Deny by default | Runs a local executable; its tools reach the agent |
| `mcp.server.remote` | high | Connect a `transport: "http"` MCP server | Deny by default | Sends tool arguments to a third-party endpoint; non-loopback HTTP is unencrypted |
| `background.service` | medium | Start `contributes.services` and keep the plugin process resident | Confirm at install | Supervised with backoff; visible on the Plugins page |
| `bus.publish` | medium | `bus.publish` to declared topics | Confirm at install | Other plugins can act on the message |
| `bus.subscribe` | medium | `bus.subscribe` to declared patterns | Confirm at install | Can observe another plugin's messages |
| `browser.cdp` | high | `pi.browser.*` against the host work-panel guest | Confirm at install | Guest bounds are clamped to the calling plugin view; CDP is allowlisted |
| `desktop.control` | high | `pi.desktop.listOperations`, `pi.desktop.invoke`, including the reviewed `session/collaboration/*` operations | Confirm at install | Shared with the local MCP control plane's reviewed operation catalog, except for operations marked plugin-only: the six `session/collaboration/*` operations reach the plugin gateway but are deliberately absent from the MCP-visible catalog and have no renderer mutation channel; collaboration `spawn`/`send` additionally require an active plugin Agent tool invocation, whose source Session/turn/invocation identity is injected by the host; panel cancellation is limited to that plugin's own deliveries; a `dangerous` operation needs `confirm: true` from the plugin **and** the user's answer to a host-owned native dialog that names the catalog operation; the MCP bearer token and Electron channel names are never exposed |
| `ui.microphone` | medium | `navigator.mediaDevices.getUserMedia({ audio: true })` inside the plugin's isolated panel | Confirm at install | Audio only; camera and every other device permission stay denied; no native handle or host secret reaches the plugin |
| `audio.capture.background` | high | `pi.audio.getInputDevices`, `openInput`, `closeInput`, `getCaptureState`, `onInputFrame` / `offInputFrame` (registered in the plugin API and gated by this permission; the two synchronous registration helpers throw the coded refusal) | Deny by default | Host owns the device; PCM16 frames only, no device handle or `MediaStream`. The host has no device backend yet, so an authorized call is refused with a coded `UNSUPPORTED` (audited); no device is opened |
| `audio.playback.background` | medium | `pi.audio.openOutput`, `writeOutput`, `stopOutput`, `closeOutput` (registered in the plugin API and gated by this permission) | Confirm at install | Host-owned playback queue, PCM16 only. The host has no device backend yet, so an authorized call is refused with a coded `UNSUPPORTED` (audited); no device is opened |
| `ui.contextCards` | low | `contributes.contextCards`, `pi.ui.refreshContextCard`, card reads and clicks | Confirm at install | Active local session ID and locale only; no messages, files, tool invocation or page execution |
| `keyboard.globalShortcut` | medium | `pi.keyboard.registerGlobalShortcut`, `unregisterGlobalShortcut`, `listGlobalShortcuts`; `contributes.globalShortcuts` | Confirm at install | Host owns Electron `globalShortcut`; a shortcut only runs the plugin's own command; conflicts are refused (`SHORTCUT_CONFLICT` / `SHORTCUT_UNAVAILABLE` / `INVALID_ACCELERATOR` / `LIMIT_EXCEEDED`, max 8 per plugin); released on unload/disable/crash |
| `models.list` | medium | `pi.models.list` | Confirm at install | Ready provider/model rows only; no secrets |
| `project.create` | high | `pi.project.create` and explicit `projectId` on session import | Confirm at install | Creates or reuses a durable project row without activating the workspace; imported sessions remain unbound unless the id is supplied |
| `projects.read` | high | `pi.projects.list()` and `projects.list` panel channel | Explicit consent | Only in-scope project names, IDs and root paths; no filesystem access, activation, creation or session rights |
| `session.artifacts.read` | high | `pi.session.artifacts.list`, `reveal`, `session:artifactsChanged` | Explicit consent | Selected local desktop session only; metadata and original file location, not contents or selection discovery |
| `session.artifacts.preview` | high | `pi.session.artifacts.preview`, `saveAs` | Explicit consent | Also requires `session.artifacts.read`; immutable bytes or a native Save As dialog; never overwrite |
| `session.autoTitle` | high | `pi.session.getAutoTitleContext`, `setAutoTitle` | Explicit consent | In-scope new local default titles only; first prompt/reply limited to 1,000/500 characters. A separate `agent.complete` grant permits model use |
| `session.read` | high | `pi.session.getLlmContext` | Confirm at install | In-flight tool session only; compaction-aware projection (D019 / D336) |
| `session.import` | high | `pi.session.import`, `pi.session.importBatch` | Confirm at install | Imports only into the calling plugin's declared session sources; bounded and rate-limited |
| `session.observe` | medium | `session:turnStarted`, `session:userMessagePersisted` | Confirm at install | In-scope identifiers only, process only; no history, message text, or mutation rights. |
| `session.read.history` | high | `pi.session.list`, `get`, `listMessages` | Explicit consent + global activation | Read full paginated desktop and plugin-imported history across projects; not `getActive` |
| `session.update.all` | high | `pi.session.rename`, `appendMessage`, `replaceMessages` | Explicit consent + global activation | Rename, append or replace the entire transcript, including other plugins' imports |
| `session.delete.all` | high | `pi.session.delete`, `deleteMessage`, `truncateFrom` | Explicit consent + global activation | Trash or purge a session, remove messages and replies, or discard a suffix |
| `session.read.all` | high | `pi.session.getActive`, visible native `pi.session.listMessages` | Confirm at enable | Only the visible conversation in the plugin project scope; up to six text excerpts of 400 characters, no arbitrary history browsing |
| `composer.transform` | medium | `contributes.composerTransforms`, `onComposerTransform` | Confirm at enable | Receives draft text and optional model key only on an explicit click. No send, history or attachment access. |
| `composer.suggest` | medium | `pi.composer.suggest`, `getSuggestionTarget`, `suggestCandidates`, `clearSuggestion`, `composer:suggestionRegenerate` | Confirm at enable | Probe a visible empty editor and offer one line or up to three choices. [Session retention](03-plugin-api.md#session-retained-suggestions), shell controls and owner-only refresh need no additional grant. No draft read or automatic send. |
| `session.read.own` | medium | `pi.session.list`, `pi.session.get`, `pi.session.listMessages` | Confirm at install | Reads only sessions imported by the calling plugin; no cross-plugin access |
| `session.update.own` | medium | `pi.session.rename` | Confirm at install | Renames only the calling plugin's active imported sessions |
| `session.delete.own` | high | `pi.session.delete` | Confirm at install | Trash/purge only the calling plugin's imported sessions; rate-limited |
| `usage.read` | medium | `pi.usage.listTurns` | Confirm at install | Read-only listing of completed-turn facts (per-turn token counters and identifiers, keyset-paginated); no message body and no write path |
| `agent.complete` | high | `pi.agent.complete` | Confirm at install | Host-owned one-shot; spends user quota; `includeSessionContext` also needs `session.read` |
| `agent.run` | high | `pi.agent.run` | Explicit consent | Independent explicit-context multi-turn model use; no current chat |
| `agent.run.project` | high | Native run Read/Glob/Grep | Explicit consent | Captured local workspace or narrower directory only |
| `agent.run.project.write` | high | Native run Write/Edit | Explicit consent | Also needs run/project grants; read-only input still denies writes |
| `speech.adapter.register` | high | `pi.speech.registerAdapter` / `unregisterAdapter` | Confirm at install | Registers a speech protocol. Handles stay in the guest; HTTP plans are executed by the host with the bound provider key and must stay on that origin. Built-in protocol ids are reserved |

Host-rendered `contributes.uiSlots` requires no additional grant. The host
renders bounded text, badges, buttons and menus; a click can invoke only a
command of the declaring plugin. The slot passes no message, draft, selection,
session or window usage and grants no renderer code execution.

## 2A. A permission is the switch; the manifest carries the range

Two capabilities are too coarse to be answered by a name alone, so the name says
whether the plugin may act and a manifest field says how far. Both fields are
enforced by the host, shown to the user next to the permissions, and validated at
install time.

| Field | Bounds | Absent or empty means |
|---|---|---|
| `net.domains` | Every host-owned egress path: panel/view sessions, `pi.net.fetch`, WebSocket and remote HTTP MCP endpoints | No egress unless `net.anyHost` is effectively granted; operation-specific permissions remain required |
| `fs.read` / `fs.write` / `fs.delete` | Which paths that file mode may touch | No standing reach; every access falls to a confirmation |

Failing closed on an absent field is what makes the two safe to omit: a
manifest that says nothing grants nothing. See
[04-plugin-security.md](04-plugin-security.md) §6 and §8.1, and ADR 0088.

An effective, explicitly approved `net.anyHost` grant is the network exception:
it lifts the domain range only, never the operation permission, allowed URL
protocols or cloud metadata protections. Manifest declaration alone is not a
grant. Every host-owned egress path uses the same effective decision.

The two are also linked. `fs.read` may declare the whole tree because a read
only becomes a leak when the bytes can leave, and `net.domains` closes that
half. `fs.write` and `fs.delete` are dangerous on their own, so a whole-tree
pattern (`**`, `**/*`, `*/**`, `./*`) fails manifest validation for those modes.

## 2B. Deletion

`fs.delete` is the one file mode whose damage is not undoable by re-running the
plugin, so it carries three bounds the other modes do not:

1. **Two tiers.** `own: true` lets a plugin remove files it wrote itself — the
   host keeps a write ledger in the plugin's data directory — with no scope and
   no prompt; a file the user has modified since drops out of the ledger.
   Deleting anything else needs a declared `scope`, and out-of-scope paths ask
   the user.
2. **The OS trash.** Removal goes through `shell.trashItem`, never `rm`, and
   never recursively: a non-empty directory is refused rather than emptied. The
   host keeps no copy of the user's data to provide this.
3. **A rate brake.** 50 deletes per rolling 60s per plugin. Past it the user is
   asked once with the reason given as rate rather than path, because
   `recursive: false` bounds one call and not a `glob` plus a loop.

## 3. Permission dependencies

- [History, update and deletion](03-plugin-api.md#session-history-and-edits) are
  independent. None implies another or grants visible-session discovery. Neither
  a manifest declaration nor project-only activation suffices. Private, assistant
  and native CLI sessions remain excluded even with all three grants.

- `ui.panel` is required to load a panel entry
- [Launcher triggers](03-plugin-api.md#launcher-triggers) use the existing
  `ui.panel` grant, not `keyboard.globalShortcut`. Main accepts input only
  from the current launcher's top-level frame and rechecks the panel grant,
  declared trigger ID and full match. Only the chosen panel can consume it.
  No plugin gains a keystroke feed or access to other queries.
- `ui.view` is required for both work panel tabs and sidebar pages. It is
  independent of `ui.panel`; neither placement requires a detached window.
  `contributes.views[].scope` (`global`, `project` or `session`) controls live
  page reuse only. It neither changes activation scope nor grants access to
  sessions or files. All instances share the plugin's storage partition; the
  scope adds no project path or session ID to the page URL or plugin API.
- [Editing surfaces](plugin-editing-surfaces.md) reuse existing grants:
  `view.setLayout` needs a current `ui.view` focus editor; `view.setPlacement`
  additionally needs `ui.panel` and a direct trusted gesture. Capture is limited
  to the caller's visible ordinary panel (`ui.panel`) or work panel (`ui.view`).
  `themes.preview` / `themes.trial` need live `ui.theme`; preview has no live app
  pixels and trial saves only after the separate Keep confirmation.
- [`pi.ui.revealView`](03-plugin-api.md#reveal-a-work-panel-view) and the panel
  channel `ui.revealView` require `ui.view` and activation in the current project.
  Only the caller's work panel views in the current local session are eligible.
  This grants no sidebar navigation, session switching or `renderer.extension`.
- Only work panel views may set `acceptsTranscriptSelection: true`. This requires `ui.view` and
  activation in the current project. Only an explicit choice in the local
  desktop message menu sends the selected text and session ID to that view.
  This grants no selection or session reader, session or composer write access,
  or `renderer.extension`. See [transcript selections](03-plugin-api.md#transcript-selections).
- `agent.tool.register` is required to contribute agentTools
- When `fs.write` is present, it is recommended to also declare `fs.read`
- `manifest.fs.<mode>` requires the matching `fs.<mode>` permission; a scope
  nobody can use fails validation rather than being silently ignored
- `fs.requestDirectory` (the `userSelected` root) is gated on `fs.read`; writing
  or deleting inside the chosen directory still needs `fs.write` / `fs.delete`
- A contribution whose permission is missing fails manifest validation
  (`themes`, `mcpServers`, `services`, `bus`); `skills` is the exception and is
  skipped at load time instead (see
  [02-plugin-manifest-schema.md](02-plugin-manifest-schema.md) §7)
- Lifecycle and state events need no permission: `workspace:changed`,
  `session:modelChanged`, `session:turnEnded`, and `plugin:settingsChanged`
  arrive on the existing plugin event channel, and subscribing to an unknown
  event name does not error

## 3A. Plan operating-state rule

Every `agentTools` contribution is denied in Plan, regardless of this matrix's
risk or default policy. `agent.tool.register` authorizes registration for
Agent, not visibility in Plan. The host returns `PLUGIN_DISABLED_IN_PLAN` for a
direct Plan call and records the denial. Plugin tools become eligible only
after the same Agent is approved into Agent mode.

## 4. Permission display copy

English is the primary copy. The zh-CN column holds the localized example strings.
A file permission is never shown alone: the declared scope is rendered beside it,
so "Modify the files it lists" is followed by the list.

| Permission | English copy | zh-CN example |
|---|---|---|
| `fs.read` | Read the files it lists | 读取它列出的文件 |
| `clipboard.read` | Read the current clipboard and retained history | 读取当前剪贴板和保留的历史 |
| `fs.write` | Modify the files it lists | 修改它列出的文件 |
| `fs.delete` | Delete the files it lists, to the trash | 删除它列出的文件（进回收站） |
| `notify` | Show in-app and native notifications | 显示应用内和系统通知 |
| `agent.tool.register` | Provide executable tools to the AI Agent | 向 AI Agent 提供可执行工具 |
| `agent.prompt.inject` | Adjust agent instructions | 调整智能体指令 |
| `agent.extension` | Run code inside the agent | 在 agent 内运行代码 |
| `net.fetch` | Access the network | 访问网络 |
| `shell.openExternal` | Open external links | 打开外部链接 |
| `ui.theme` | Provide a theme | 提供主题 |
| `ui.settings` | Add a sandboxed Settings entry in Extensions | 在“扩展”中添加沙盒设置项 |
| `ui.window.appearance` | Set the window background | 设置窗口背景 |
| `mcp.server.local` | Run a local MCP server | 运行本地 MCP 服务 |
| `mcp.server.remote` | Reach a remote MCP server | 连接远端 MCP 服务 |
| `background.service` | Keep a background service running | 保持后台服务运行 |
| `bus.publish` | Send messages to other plugins | 向其他插件发送消息 |
| `bus.subscribe` | Receive messages from other plugins | 接收其他插件的消息 |
| `browser.cdp` | Control the work-panel browser | 控制工作面板浏览器 |
| `models.list` | List authenticated models | 列出已登录的模型 |
| `projects.read` | List in-scope projects and folder paths | |
| `session.artifacts.read` | List and locate files delivered in the selected conversation | |
| `session.artifacts.preview` | Preview or save copies of delivered files | |
| `session.autoTitle` | Name new conversations from bounded first-turn text | |
| `session.read` | Read the current conversation sent to the model | 读取当前发给模型的对话 |
| `session.import` | Import bounded session history into your declared sources | 导入受限的会话历史到已声明的数据源 |
| `session.observe` | Observe session activity | 监听会话活动 |
| `session.read.history` | Read all conversation history | |
| `session.update.all` | Edit any conversation | |
| `session.delete.all` | Delete conversations and messages | |
| `session.read.all` | Read recent text in the visible conversation | 读取当前可见会话的最近正文 |
| `composer.transform` | Rewrite a draft on request | 按需改写草稿 |
| `composer.suggest` | Offer a Composer suggestion | 在输入框提供建议 |
| `session.read.own` | Read sessions imported by this plugin | 读取此插件导入的会话 |
| `session.update.own` | Rename sessions imported by this plugin | 重命名此插件导入的会话 |
| `session.delete.own` | Trash or purge sessions imported by this plugin | 将此插件导入的会话移入回收站或清除 |
| `usage.read` | Read usage statistics | 读取用量统计 |
| `agent.complete` | Run a one-shot completion with your models | 用你的模型发起一次补全 |
| `agent.run` | Run an independent agent with your models | 用你的模型运行独立 Agent |
| `agent.run.project` | Let agent runs read project files | 允许独立 Agent 读取项目文件 |
| `agent.run.project.write` | Let agent runs edit project files | 允许独立 Agent 修改项目文件 |
| `speech.adapter.register` | Register a speech adapter | 注册语音适配器 |
| `audio.capture.background` | Use the microphone in the background | 后台使用麦克风 |
| `audio.playback.background` | Play audio in the background | 后台播放声音 |
| `keyboard.globalShortcut` | Register system-wide shortcuts | 注册系统级快捷键 |
| `net.websocket` | Open real-time connections | 建立实时双向连接 |

## 5. Adding permissions on upgrade

If new permissions appear on upgrade:

1. Compute the diff
2. Force user confirmation
3. If not confirmed, cancel the upgrade or disable the new capabilities (canceling the upgrade is recommended)

## 6. Runtime check pseudocode

```ts
assertPermission(pluginId, perm) {
 if (!granted(pluginId, perm)) throw ERROR_PERMISSION_DENIED
}
```

Every Host API entry point must assert first. A file entry point then passes
three more gates, in this order — a later gate can only refuse, never widen:

```ts
assertFsAccess(pluginId, mode, requestedPath, sessionId) {
 assertPermission(pluginId, `fs.${mode}`)              // declared AND granted
 full = realpathWithinRoot(root(pluginId, mode, sessionId), requestedPath)
 if (!full) throw NOT_FOUND | INVALID_ARGUMENT         // symlinks resolved first
 if (isDenied(full) || isHostReserved(full)) throw ERROR_PERMISSION_DENIED
 if (!inScope(full, declaredScope(pluginId, mode))) await confirmWithUser(...)
}
```
The `workspace` root is the invoking tool session's project, falling back to the
visible workspace for a panel call (ADR 0266).

## 7. Acceptance

1. Unauthorized API calls fail
2. Permission copy is visible in the install UI, and a file permission shows its
   declared scope alongside
3. Upgrades that add permissions prompt the user
4. A write or delete outside the declared scope prompts, and a denial is audited
   as `PERMISSION_DENIED`
5. `.env` and `.git/**` stay unreadable under a whole-tree read scope, and do not
   appear in `fs.glob` results either
6. A symlink inside the root pointing outside it does not carry an access out
7. A delete lands in the OS trash, refuses a non-empty directory, and is
   interrupted past 50 removals in a rolling minute
8. A plugin declaring only the legacy `fs.*.workspace` names loses write and
   delete reach, and the Plugins page says so

### Session expert declarations

| Permission | Risk | API surface | Approval |
| --- | --- | --- | --- |
| `agent.expert` | high | Declare versioned session experts, not execution or access to chat history | Separate explicit grant |
| `net.anyHost` | high | Allow private expert HTTP MCP declarations outside `net.domains`; no network runtime is added | Separate explicit grant |

Neither grant implies the other. The registry requires a distinct approval
marker for each, even when an old row contains the permission name. See
[session experts](19-session-experts.md).

### Per-turn model context

| Permission | Risk | API surface | Approval |
| --- | --- | --- | --- |
| `agent.modelContext` | high | `contributes.modelContext` + process `onModelContext` | Explicit install/development/update approval, never inherited |

Only identifiers and optional model metadata enter the hook. Text is bounded,
marked untrusted, scoped to one managed desktop turn and rechecked on each
request. No history, draft, project path, system prompt or subagent is exposed.

### Active-session follow compatibility

- session.getActive and session:activated require session.read.all and current
  plugin project scope, not transcript/enumeration access.
- Guests also require ui.view and session.artifacts.read, the main frame and
  matching docked-view identity or live standalone-panel ownership. Artifact
  APIs remain docked-only.
- Remote/SideAsk selections, replaced hosts, stale reads and revoked grants
  do not expose active-session data.
- Expert readWorkspaceFile uses current Host authorization and declared read
  paths, not a resident plugin filesystem grant. Protected/profile paths, links,
  traversal and files over 1 MiB are refused; authorization is rechecked after I/O.
