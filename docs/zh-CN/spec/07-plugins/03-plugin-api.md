# 03. 插件 API

## 项目根目录授权

`pi.fs.projectRoot` 仅供插件进程调用，同时要求有效的 `fs.read`/`fs.write`、
两个模式均声明 `root: "userSelected"`，并处于当前项目作用域。
它提供独立且归加载实例所有的根目录身份，不改变 `requestDirectory` 或普通文件系统范围。
旧宿主须先检查 API 是否存在。四种操作、错误、身份检查和生命周期见
[项目根目录契约](plugin-project-roots.md)。

## 受信任上下文策略

受信任 Agent 扩展可注册 manifest 声明的 `contextStrategies`。这是需主动选择的
历史投影接口，不是 `onModelContext` 的别名。内置默认值与原生压缩保持不变。
SDK、信任、状态、失败、取消与兼容性契约见[上下文策略](20-context-strategies.md)。

## Compatibility aliases

进程插件调用 `pi.net.getCapabilities()`，面板调用 `invoke("net.getCapabilities")`，
返回同一能力契约：`fetchRedirectModes` 为 `follow`、`error`、`manual`，
`binaryResponseBody` 为 `true`，`maxResponseBodyBytes` 为 16777216（base64 响应上限）。
该面板通道由宿主内置处理，不进入插件的 `onPanelInvoke`。查询不发网络请求，
无需也不授予 `net.fetch`；实际请求仍受权限、egress 策略和域名白名单约束。
插件必须仍处于已加载且未卸载的状态。

`net.fetch` 使用 `responseType: "base64"` 时，`contentType` 取响应的 Content-Type，缺失时为 `application/octet-stream`；`byteLength` 是编码前实际读到的字节数（空响应为 0），不采信 Content-Length。文本响应不新增这两个字段。

`PluginFsPreview.mtimeMs?` 为宿主提供的修改时间（Unix 纪元毫秒），可能缺失。`PluginModelContextResult` 是 `{ text: string }` 的导出类型，异步钩子仍可不返回内容。

`PluginNetFetchInput.maxResponseBytes` limits decoded response-stream bytes and
must be a positive safe integer. `maxBytes` remains supported. Both supplied
values are validated independently and the smaller limit wins. Omitting both
preserves existing defaults and the binary cap. Permissions remain unchanged.

`PluginAppearance.fontScale` equals normalized `typography.fontScale` for reads
and change broadcasts, defaulting to `1`. Docked pages are already scaled by
the host; do not apply this factor to CSS font sizes or page zoom again.
Use it only where rendering logic such as canvas, PDF, or images needs it.

`PluginModule.onModelContext` 沿用 `PluginModelContextHook` 的取消信号，
支持同步或异步返回 `{ text } | void`；宿主统一 `await` 两种形式。
原有的仅进程侧 `agent.modelContext` 权限和执行路径不变，不新增对话内容读取或钩子通道。

SDK 辅助函数 `resolveMcpRefs(record, settings, mode?)` 新增可选的
`"env" | "headers"` 模式，保留原有双参数调用。解析 MCP 声明时需选择
对应模式：`env` 拒绝受保护变量覆盖，`headers` 拒绝 CR/LF。两者均拒绝
危险记录键和引用键、NUL、缺失或无效的设置；引用只读取自有属性，
仅接受非空字符串、有限数值或布尔值。不对任意值强制转型或静默清洗配置，
而是返回验证失败（参见[清单验证](/zh-CN/spec/07-plugins/02-plugin-manifest-schema) §7）。

> **翻译说明：** 本页是与 [英文源规格](/spec/07-plugins/03-plugin-api) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


## 1. 设计原则

1. 小巧稳定
2. 权限驱动
3. 异步优先
4. 可审计
5、不要暴露主机内部对象

## 2. 运行时注入的对象

在插件运行时内部，有一个全局可用：

```ts
declare const pi: PiPluginHostApi;
```

## 3. API 概述（MVP）

### 应用程序
```ts
pi.app.getVersion(): Promise<string>
pi.app.getLocale(): Promise<string>
pi.app.getAppearance(): Promise<PluginAppearance>
pi.app.setTheme(themeId: "system" | "light" | "dark" | `plugin:${string}`): Promise<void>
```

`app.getAppearance` 返回宿主当前正在呈现的外观，让插件（或它的面板）可以
完全跟随应用的语言与配色：

```ts
type PluginAppearance = {
  theme: string        // 原始偏好："light" | "dark" | "system" | "plugin:<pluginId>:<themeId>"
  base: "light" | "dark" | "system"  // 该偏好解析出的调色板
  locale: string       // 当前语言标签（例如 "en"、"zh-CN"）
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null
}
```

面板通过桥通道 `app.getAppearance` 读取同一个值，并在 `appearance:changed`
事件（见下文）上收到实时更新。插件进程通过 `pi.events` 收到同一事件。在没有该通道的
旧宿主上，调用以 `UNSUPPORTED` 拒绝；面板应回退到操作系统偏好和它自己的面板内选择。

`app.getLocale` 与 `getAppearance().locale` 是同一个语言标签。插件自有界面（面板、
视图、widget、设置入口、toast、运行时命令标题）据此自行本地化。宿主不再给更多贡献字段
加 `{ en, "zh-CN" }`；生成式 `contributes.settings` 标题保持作者语言纯字符串
（ADR 0280）。宿主拥有的身份文案（`manifest.i18n`）以及已经落地的 chrome 标签
（`ui.title`、视图标题、设置入口）仍走既有契约（ADR 0267、ADR 0082）。

`app.setTheme`（需要 `ui.theme`，ADR 0260）应用与设置选择器相同的
`AppSettings.theme`。接受内置偏好或当前已注册的插件主题 id；未知 id 以
`INVALID_ARGUMENT` 拒绝。宿主会持久化设置、刷新原生 chrome / 面板外观，
并向渲染进程发出 `settingsChanged`。

### 主题（需要 `ui.theme`）

调用方插件自有主题的运行时注册表。生产模式可用，无需卸载/重载（ADR 0260）。

```ts
pi.themes.upsert(input: {
  id: string;           // 本地 id，规则同 contributes.themes[].id
  label: string;
  base: "light" | "dark";
  css: string;          // 使用 sanitizeThemeCss 消毒
}): Promise<void>

pi.themes.remove(themeId: string): Promise<void>
pi.themes.list(): Promise<Array<{ id: string; themeId: string; label: string; base: "light" | "dark" }>>
```

- 完整 id 命名空间为 `plugin:<pluginId>:<themeId>`。
- 对已有 id 的 `upsert` 覆盖 label / base / css。
- 不再有单插件主题数量上限；CSS 体积上限与消毒器仍然生效。
- upsert/remove 后宿主发出 `pluginChanged`（`reason: "themes"`）并刷新面板外观，
  使**当前激活**主题立即重新着色。

### 插件
```ts
pi.plugin.getId(): string
pi.plugin.getManifest(): PluginManifestV1
pi.plugin.getSettings<T=Record<string, unknown>>(): Promise<T>
pi.plugin.setSettings(partial: Record<string, unknown>): Promise<void>
pi.plugin.getDataPath(): Promise<string> // plugin-private directory
```

插件页面会渲染 `contributes.settings` 中声明的字段，并将修改持久化到插件私有设置文件。
支持生成字符串、数字、布尔、枚举、JSON 和 `shortcut` 控件。生成式 `title` /
`description` / `enum[].label` 是作者语言纯字符串，宿主不会在这些字段上解析 locale
map。需要本地化设置页的插件应贡献 `settingsDestinations` 并读取 `pi.app.getLocale`
（ADR 0280）。快捷键仅属于插件域：只有在 AsterDesk 窗口聚焦且插件激活范围匹配当前项目时，
才会调用声明的命令；本版本不会注册操作系统全局快捷键。用户编辑后，主机会向插件发送
`plugin:settingsChanged`，便于刷新内存中的配置。

### 命令
```ts
pi.commands.register(def: {
 id: string
 title: string
 keywords?: string[]
 run: () => Promise<void> | void
}): Promise<void>

pi.commands.unregister(id: string): Promise<void>
```

命令 ID 保留现有格式，Host 不新增命名空间，也不改名历史 ID。同一插件可以注册或更新自己的命令；其他插件不能覆盖或注销该命令，请求失败时原命令及处理器保持不变。注销不存在的命令仍为空操作。卸载插件只移除其自身命令，重载后可以重新注册。

### 语音（`speech.adapter.register`）
```ts
pi.speech.registerAdapter(adapter: {
  protocol: string
  label: string
  roles: Array<"transcribe" | "synthesize">
  handle: (input) => Promise<{ kind: "text"; text: string } | { kind: "audio"; mimeType: string; data: string } | { kind: "http"; call: SpeechHttpCall }>
}): Promise<void>
pi.speech.unregisterAdapter(protocol: string): Promise<void>
```

handle 留在插件进程。内置协议 id `openai_audio` 和 `openai_chat_audio` 保留。
HTTP 计划由宿主用绑定 provider 的密钥代发，且必须落在该 origin。


### 用户界面
```ts
pi.ui.openPanel(options?: { title?: string }): Promise<void>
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

`ui.notify` 仍然是应用内 Toast。本机交付可通过以下方式选择加入
`ui.showNativeNotification` 并由相同的清单 `notify` 保护
许可。 `requestNotificationPermission` 执行平台原生
通过显示简短的确认通知来进行权限探测； Electron 确实
不暴露跨平台只读通知权限API，所以
`unknown` 在第一次探测之前以及操作系统执行探测操作时返回
不报告结果。本机交付是尽力而为：操作系统策略可能会抑制
横幅而不更改持久任务通知收件箱。点击已交付的插件通知会恢复并聚焦主窗口，
但不会激活会话或创建持久任务通知。

### 项目（需要 `project.create`）

```ts
pi.project.create(input: { path: string }): Promise<{
  projectId: number
  path: string
  name: string
}>
```

该方法创建或复用宿主持久项目记录，但不会切换当前工作区。返回的
`projectId` 可以显式传给 `pi.session.import()` 或
`pi.session.importBatch()` 的单项。插件传入项目 id 时必须持有
`project.create`；省略 `projectId` 的导入会保持未绑定，`projectPath` 只是历史来源
元数据，本身不会创建项目。

### 项目发现（需要 `projects.read`）

`await pi.projects.list()` 与面板桥通道 `projects.list` 都要求用户明确授予 `projects.read`。
旧宿主可能没有 `pi.projects`。调用方不能通过参数指定项目、身份或激活范围。
缺少权限时返回 `PERMISSION_DENIED`，目录不可用或作用域未知时返回 `[]`。

```ts
type PluginProjectInfo = {
  projectId: string; // decimal projects.id, not the workspace group ID
  name: string;
  primaryPath: string;
  roots: Array<{ path: string; name: string; primary: boolean }>;
};
```

每个作用域内的持久项目对应一项。按最近打开时间降序、数字 ID 升序排列，置顶不改变顺序。
只有项目组主记录使用组显示名和有序的附加根目录。每个根目录都必须满足激活范围，主根目录始终排在首位。
查询项目组失败时，宿主仅返回单个根目录。远程身份保持不透明。激活状态改变或宿主被替换后应丢弃结果。
列出项目不会切换工作区，也不授予创建、导入、文件访问或历史访问权。详见[项目发现决策](/adr/plugin-project-list)。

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

`PluginFsReadOptions` is `{ workspacePath: string }`. The optional argument on
`list` and `readPreview` must match the call's current root exactly: it guards
identity/staleness, never selects a root or grants access. Malformed options fail
with `INVALID_ARGUMENT`, stale identities with `WORKSPACE_CHANGED`; existing
single-argument local calls retain their behavior.

Persisted remote projects expose an opaque `remote-project:` identity in `path`
and their bound remote root in `remote.path`. Only listing and classified preview
use the paired remote host's capability-negotiated read-only plugin-files channel.
Other filesystem operations reject remote identities without local fallback.
Read grants, scopes, sensitive-file denial, canonical containment, bounded output,
response validation and post-await lifetime/workspace/authorization checks apply.
Older or unavailable hosts fail explicitly instead of returning empty success.
### 工作区/fs
```ts
pi.workspace.get(): Promise<{
  path: string;
  name: string;
  projectId?: string;
  roots?: Array<{ path: string; name: string; primary: boolean }>;
  remote?: { path: string; readOnly: true };
} | null>

pi.fs.readText(pathFromRoot: string): Promise<string>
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
  path: string;        // 相对 root，可直接用于 readText / list
  isDirectory: boolean;
  size?: number;       // 仅文件
}>>
pi.fs.remove(pathFromRoot: string): Promise<void>
pi.fs.requestDirectory(): Promise<{ path: string; name: string } | null>
```

`workspace.get` 回答主根——`path` 与其叶子 `name` 都保持不变——并在该文件夹属于某个项目组
（ADR 0249）时额外给出 `projectId` 与 `roots`：项目组按自身顺序登记的全部文件夹，主文件夹在前，
每项为 `{ path, name, primary }`（ADR 0263）。`workspace:changed` 携带同一对象，两者都由主机持有
的项目组记录回答，因此事件与主动拉取不会互相矛盾。无法解析项目组的主机会省略 `projectId` 与
`roots`，也就是插件本来就会处理的 `{ path, name }`；读取这些元数据不需要新权限，也不新增 SDK 方法。

`fs.readPreview` 为一份已存在且可读取的文件做应用内预览分类。它与 `fs.readText`
使用相同的 `fs.read` 检查，拒绝目录，并返回 `text`（上限 512 KiB）、`image`
（上限 5 MiB，data URL）、`binary` 或 `tooLarge`。插件不会收到绝对路径。

`fs.openDefault` 使用操作系统默认关联应用打开一个已存在的文件。它与
`fs.readText` 使用相同的 `fs.read` 根目录、符号链接、受保护路径、拒绝列表和范围检查；
目录会被拒绝。主机会记录这次操作。路径默认相对根目录；只有「本项目已注册的另一个文件夹根」
之内的绝对路径才会被接受，而且**只有这个动作与 `fs.reveal` 接受**（其他模式一律不接受
绝对路径），该根随即成为这次请求的包含基点（ADR 0249 §5、ADR 0264）——这正是视图用来指
名「非主文件夹里的文件」的形状。

`fs.reveal` 在操作系统文件管理器中显示一个已存在且可读取的文件，并在平台支持时选中它。
它使用相同的 `fs.read` 检查，拒绝目录，并记录成功和失败。路径的接受方式与 `fs.openDefault`
完全一致：默认相对根目录，落在本项目另一个已注册文件夹根之内时可以是绝对路径（ADR 0264）。

路径相对于该模式的 root —— 工作区，或者当该模式声明
`root: "userSelected"` 时，用户通过 `requestDirectory()` 选中的目录。
每种模式能到哪些路径由 `manifest.fs` 决定；范围之外会问用户，
而凭证 deny-list 压过两者（参见
[04-plugin-security.md](/zh-CN/spec/07-plugins/04-plugin-security) §6）。
`remove` 不递归，并且把路径移进系统回收站。
在 `workspace` 根下，路径相对于调用该调用的工具会话所属的项目，面板调用没有工具会话时
回退到可见工作区（ADR 0266）。

`list` 返回单个目录的条目（按名称排序），使插件可以惰性遍历目录树，
而不必拉取整个仓库的 `glob` 再自行重组。它施加与 `glob` 完全相同的守卫，
因为列目录本身就是一次读取：读取范围之外的文件不会出现，被拒绝的名称与
受保护路径不会出现，`node_modules` 之类的重目录会被跳过。目录始终返回，
因此即使范围很窄也能得到可导航的树；单次调用最多返回 1000 个条目。
SDK 导出共享上限 `PLUGIN_FS_LIST_MAX_ENTRIES = 1000`；
此新增导出不改变运行时的目录列举行为。

###代理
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

注册的插件代理工具是仅代理的贡献。在 Plan 期间
主机将它们从模型工具列表中过滤出来并拒绝直接执行
`PLUGIN_DISABLED_IN_PLAN`，包括当明显风险为 `low` 时，用户
具有 `allow-session` 授予，或者会话权限模式为 `auto`。一个
成功的计划批准使相同的注册工具再次符合资格
所选的 Agent 权限策略。

```ts
type ToolExecContext = {
 sessionId: string
 turnId?: string
 /** 本会话执行模型，`providerId/modelId`。这是配置，不是转录。 */
 modelKey?: string
 thinkingLevel?: ThinkingLevel
 signal?: AbortSignal
 log: (msg: string) => void
}
```

`turnId` 对宿主驱动的回合会被填充，并与对应的 `session:turnEnded` 事件（§5）的
`turnId` 一致。

### models（需要 `models.list`）
```ts
pi.models.list(): Promise<PluginModelInfo[]>

type PluginModelInfo = {
  key: string                 // `${providerId}/${modelId}` — 第一个斜杠切开
  providerId: string
  providerName: string
  modelId: string
  label: string
  supportsReasoning: boolean
  thinkingLevels: ThinkingLevel[]
}
```

只返回已启用且已认证的 provider 行（API key、OAuth 或 `authKind: "none"`）。不含密钥。
`models.list` 也是面板桥通道，选择器页面可以自行填充。宿主传输不可用时返回空列表，不记警告（D080）。

### session（需要 `session.read`）
```ts
pi.session.getLlmContext(): Promise<PluginLlmContext>
```

插件不能传入 session id。身份来自进行中的 `plugins.execute` 会话（D333 / D336）。
在工具执行之外调用会以 `INVALID_ARGUMENT` 失败。子代理行会被省略。插件自己
正在飞行的工具调用会从尾部剥掉。compaction 摘要替换检查点之前的历史。
合计内容上限 200k 字符。

### 插件拥有的会话（P0/P1；需要对应权限）

插件只能导入和管理归属于自身的会话。来源必须在
`manifest.contributes.sessionSources` 中声明；主机提供本地化来源标签，并生成
持久会话 id 与消息 id。导入会话不会绑定工作区、provider 或 model；只有调用方显式
提供已有的 `projectId` 时才会绑定项目；原始导入值仍在 `get().history` 中返回。

```ts
type PluginSessionSourceContrib = {
  id: string
  label?: string | { en: string; "zh-CN": string }
}

pi.session.import(input: {
  source: string
  externalId: string
  title: string
  projectId?: number | null // 来自 pi.project.create；省略即未绑定
  projectPath?: string | null
  modelId?: string | null
  providerId?: string | null
  createdAt: string // RFC3339
  updatedAt: string // >= createdAt
  messages: Array<{
    role: "user" | "assistant" | "tool"
    content: string
    createdAt: string // 会话内单调递增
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

导入以 `(pluginId, source, externalId)` 幂等。`skip` 批量导入逐项继续，`fail`
批量导入在任一项失败时全部回滚。`trash` 隐藏会话但保留其转录本和来源；`purge`
同时删除两者并允许重新导入。读取、重命名和删除均按归属限制；未声明来源返回
`PERMISSION_DENIED`。

### 跨项目会话历史和编辑

以下插件进程权限各自独立，均要求用户明确同意且插件在全局激活。仅在清单中声明不足以获得权限。

| 授权 | `pi.session` 方法 |
|---|---|
| `session.read.history` | `list`、`get`、`listMessages`，沿用上文签名 |
| `session.update.all` | `rename`、`appendMessage`、`replaceMessages` |
| `session.delete.all` | `delete`（默认移至 `trash`，可选永久 `purge`）、`deleteMessage`、`truncateFrom` |

每项权限覆盖各项目中符合条件的桌面会话和所有插件导入的会话，排除私有会话、助手会话和原生 CLI 会话。
回收站中的会话仅在永久删除时可见。访问范围外的会话返回 `NOT_FOUND`。每次调用都由代理层确定 `pluginId` 和作用域。
更广的授权只优先用于其对应方法，其他方法仍按单独授予的 `.own` 权限或可见会话权限处理。
未获授权时返回 `PERMISSION_DENIED`。失去全局激活资格后，待处理的历史读取失效。
这些权限都不包含 `getActive`、`getLlmContext`、导入权限或其他授权。

`list` 和 `listMessages` 返回 `{ items, nextCursor? }`。逐页传回游标，直到响应不再包含游标。
每页最多 200 个会话或 500 条消息。消息内容默认限制为 64,000 个字符，最多 512,000 个字符，需检查 `contentTruncated`。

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

- 编辑只接受用户或助手文本及可选的 ID、模型和服务商标识符。工具行与控制元数据会被拒绝。
  省略 `id` 时自动生成。用同一 ID 重试完全相同的追加操作不会重复写入，内容冲突则返回 `CONFLICT`。
- `replaceMessages` 替换**全部**对话记录，最多 2,000 行。空数组清空记录，不得用单页历史替换整个会话。
- 删除用户提示词会同时删除其回复。找不到消息时返回 `{ deleted: false, deletedCount: 0 }`。
  截断时必须二选一。`fromMessageId` 丢弃指定消息及后续消息，`keepCount` 保留前若干条消息，可为零。
- 轮次正在执行或结算时，所有写入均返回 `TURN_RUNNING`，追加也不例外。编辑记录或删除会话还要求持久化已经完成。
  每个插件的四种消息写入共享每分钟 60 次限额，删除会话每分钟最多 20 次。消息上限 512 KiB，载荷上限 32 MiB，JSON 深度上限为 8。
- 变更成功后由 Electron 主进程发出 `sessionsChanged`。外壳可依据可选的 `sessionId` 同时刷新会话列表和受影响的对话记录，无需切换项目。插件不得自行发送该事件。

### 当前可见会话与输入框建议

新增权限 `session.read.all` 提供 `pi.session.getActive()`，返回当前会话和模型，
无可访问会话时返回 null。权限名沿用上游，但只允许读取主窗口输入框登记、且处于
插件项目作用域内的原生会话，不提供任意会话遍历或 `session.get` 权限。
`listMessages` 最多从最近 32 条记录筛选 6 条用户或助手正文，每条最多 400 个
Unicode 字符；排除工具、思考、附件、未完成消息和 Agent 间消息。禁止游标翻页。
窗口刷新、销毁、宿主替换及 A→B→A 切换使未完成读取失效。导入会话的
`session.read.own` 所有权语义不变。

新增 `composer.suggest` 权限提供以下 API：

```ts
pi.composer.suggest(input: {
  sessionId: string; turnId?: string; text: string; ttlMs?: number
}): Promise<{ shown: true } | {
  shown: false;
  reason: "session-not-visible" | "draft-not-empty" | "stale-turn" | "replaced" | "unsupported"
}>
pi.composer.clearSuggestion(input?: { sessionId?: string }): Promise<{ ok: true }>
```

对普通插件，宿主将建议整理为单行并限制为 200 字符；TTL 默认 120 秒，范围 1–600 秒。
空输入框显示灰字，Tab 填入草稿但不发送，Esc 取消；输入法及补全菜单优先。
输入文字、添加附件、切会话、新回合、超时及插件卸载会清除建议。
只有本地主窗口可上报可见会话和建议结果，插件面板及内部 invoke/RACP 不开放此入口。

内置 `pi.tab-prediction` 插件与预测设置初始均关闭。启用插件并确认权限后，
在设置中重新开启「使用会话上下文预测」。旧版摘录开关不会自动授权。每个成功回合最多
请求一次，每分钟最多三次；沿用会话模型和有效上下文（含保留的工具结果及图片），可能
产生费用。旧版模型与思考等级覆盖不再生效，自定义指令追加在末尾。插件只接收建议文本；
快照不可用时跳过，不回退到摘录。模型可返回单行建议，或用 null 表示放弃，空字符串也视为放弃。
可选的 0 到 1 置信度仅用于诊断，低分、缺分或评分无效不影响合格建议的展示，也不触发重试。
建议格式错误、字段多余或文本未通过安全检查时仍不展示。诊断只记录会话和回合短标识、耗时、
决策原因、有效分数和已知停止原因，不记录提示词、草稿、原始回复或服务商错误详情。
预测请求超时为 30 秒，超时后不重试，不展示迟到的结果。
扩展注册了请求钩子但未改写请求时仍可预测。替换、原地修改、钩子出错或无法校验时跳过预测，预测不重放钩子。
仅内置预测按会话在本机保留一条建议，不设超时。回复或预测期间切走不会中断预测，
主进程校验原会话、模型和项目，后台结果只保存到原会话。
切换会话或重启后经主进程重新校验再显示。仅粘贴、保存图片不会清除建议，Tab 保留图片，
只填草稿不发送。输入文字或使用输入法组词时暂时隐藏建议，此时返回的有效预测也会保留。
结束组词且草稿文字为空时显示同一条预测，不再次请求模型。
接受建议、按 Esc、开始新回合、删除会话或关闭预测会清除建议。

#### 随会话保留的建议

使用 `composer.suggest` 时，应在探测阶段检查 `composerSessionSuggestions`，不能等到交付建议时才检查。
若该能力缺失或值为 false，则在支持时使用普通建议组。插件加载时注册一次刷新处理函数，轮次结束后调用 `offer({ sessionId, turnId })`。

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

当会话显式绑定项目时，`projectId` 和 `bound.workspace` 报告该绑定，
`get().projectPath` 解析为绑定项目的当前路径；原始导入的 `projectPath` 保留在
`get().history` 中。

导入、重命名或删除成功后，Electron main 会为这次变更发送一次宿主拥有的
`sessionsChanged` 事件。渲染器沿用现有的 `refreshSessions()` 权威列表刷新链，
Projects 页面也会据此刷新持久项目索引；插件不需要、也不应自行发送侧栏事件。
通过该 API 创建的项目不会自动打开为侧栏项目标签，以保留现有的已关闭项目行为。

主机限制每会话 2,000 条消息、每批 100 个会话、每条消息 512 KiB、每个工具值
256 KiB、每个 payload 32 MiB、JSON 深度 8。每个插件每分钟最多 10 次单条导入、
5 次批量导入和 20 次删除。写入前会移除工具 `__pi*` 与 `piDesktop.*` 对象键。
这些导入接口不提供会话创建、任意重新绑定、服务商或模型绑定、批量删除或标签功能。消息编辑须使用上文单独授权的接口。

### 用量（需要 `usage.read`）

面向用户仍可见的未删除会话，提供只读的**已完成回合事实行**。宿主只提供
每个 turn 一行的扁平事实——计数与标识符；绝不包含消息正文、转录投影或任何
写路径。**刻意不提供仪表盘形状**：连续天数、热力图、分模型占比、高消耗
排名都是插件在这些事实行之上自己的计算——日后调整指标口径也不会变成
SDK 的破坏性变更。

```ts
pi.usage.listTurns(input?: {
  fromMs?: number      // 含端点的窗口起点（epoch ms）；默认 toMs - 30 天
  toMs?: number        // 含端点的窗口终点（epoch ms）；默认当前时间
  projectId?: number | null
  sessionId?: string
  cursor?: string      // 上一次 nextCursor 返回的不透明分页游标
  limit?: number       // 1..=500 行；默认 200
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

语义：

- 只列出未删除会话的已完成 turn。用户删除的会话会从列表中消失。
- 行按 `endedAt` 升序 + keyset 游标排列，窗口填充时翻页依然稳定；仪表盘
  展示的排名是插件自己的排序，不是宿主的。
- 窗口跨度至多 365 天；`limit` 为 1..=500（默认 200）。Electron 侧先校验，
  宿主 RPC 边界按同样界限再次校验。缺省与 `null` 边界等价；空会话标题返回
  `null`。
- `usage_json` 缺失或畸形时 cache/reasoning 计数记 0——绝不返回残缺行。

### 会话协作（需要 `desktop.control`）

官方 Session Orchestrator 组合了已审查的 desktop-control 目录；这不是第二套 session API，
也不会暴露 Electron 通道或本地 MCP bearer token。

```ts
type SessionCollaborationOperation =
  | "session/collaboration/spawn"
  | "session/collaboration/send"
  | "session/collaboration/status"
  | "session/collaboration/result"
  | "session/collaboration/cancel"

// 所有调用均使用 pi.desktop.invoke({ operation, args: [input] })。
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
type StatusInput = { sessionId: string }
type ResultInput = { sessionId: string; messageId?: string; turnId?: string }
type CancelInput = { sessionId: string; messageId?: string }
```

`spawn` 返回真实持久目标 `sessionId` 和宿主投递 `messageId`。`send` 可以双向寻址已有
Session ID，并复用该会话的项目、模型、上下文和权限配置；`messageId` 只标识一条投递，
不是 worker 身份。`status` 和 `result` 是有界投影，不会加载完整转录本。`cancel` 只中断
精确的排队投递或绑定回合，并保留目标会话及其历史。

`spawn` 中显式指定的 `modelKey` 属于 AI 自动调度的模型选择，需要该模型自身的
`ModelBinding.availableForSubagents` 许可；对用户未勾选的模型，宿主在创建 worker 之前
返回 `PERMISSION_DENIED`。省略 `modelKey` 仍然是继承——先取已勾选的模型，否则取默认
模型——显式写出默认模型自己的键同样按继承处理，而不是一次选择
（ADR subagent-model-opt-in）。

`spawn` 和 `send` 仅在插件当前 Agent 工具调用期间有效。broker 注入 `pluginId`、来源
`sessionId`、来源 `turnId` 和调用身份；插件参数不能提供或覆盖这些字段。面向用户的插件
面板可使用自有插件身份调用 `cancel`，但不能用该路径发送或创建工作。宿主执行来源权限
上限、Agent 模式目标、收件箱和 worker 限制、幂等性以及有界自主跳数。请求的完成回调是
宿主拥有的 `completion` 消息，链接到源投递，并且只在实际目标回合结算后最多创建一次。
回调是会话数据，不是新的用户授权；完成消息不会触发另一个回调。

渲染器可以读取单独的侧边栏协作投影，但插件面板不能绕过此网关调用变更操作。

### agent.run（可选；需要 `agent.run`）

仅插件进程可调用的独立多轮执行，显式传入消息，可选受限原生文件工具，支持后台状态、
事件及停止/暂停/恢复/追加消息。SDK、独立项目读写授权、限额与后置功能见
[首批契约](plugin-agent-runs.md)。不继承当前聊天、shell、Plan/Goal 或扩展，未知字段拒绝。

### agent.complete（需要 `agent.complete`）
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

宿主解析凭据，并通过与 Composer 提示增强相同的路径发起 `tools: []` 的一次性补全。
插件拿不到密钥。`includeSessionContext: true` 还需要 `session.read` 以及进行中的
工具会话。system ≤ 32 KiB；消息合计 ≤ 200k 字符；每个插件每滚动 60 秒 8 次
（`RATE_LIMITED`）；预算 90 秒（`TIMEOUT`）。

### 剪贴板/外壳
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

`openExternal` 解析 `url`，只打开 `http:`、`https:` 和 `mailto:`（D330 / ADR 0168）。
其他 scheme 以 `INVALID_ARGUMENT` 失败。

### browser（需要 `browser.cdp`）

**登录弹窗**归当前可见且活动的 HTTP(S) 页面管理，不跟随 Agent 选择的目标。
选择标签页或持有 `browser.cdp` 权限均不授予弹窗权限。
[宿主策略](12-plugin-ipc-and-host-services.md) 不新增 SDK 方法或 Agent 工具。
普通外部链接仍按 D330 白名单校验。

**选择页面元素**是内置 Browser 工具栏的用户操作，不是 SDK 方法或 Agent 工具。
宿主仅在可见标签页启用 Chromium 检查模式，期间禁止同页自动点击和原始 CDP 输入。
点击元素不会触发链接跳转。按 Esc、导航、切换标签页或会话、隐藏或关闭页面均取消待完成的选择。

宿主在所点文档（包括 iframe）的隔离环境中读取元素子树。节点与属性合计最多 12,000 个，
深度上限为 128，HTML 正文最多 100,000 个字符，超限标记截断。文件包含页面和框架信息、
选择器与限制性内容安全策略，省略脚本和事件处理器，遮盖密码与一次性验证码等字段值。
普通文本仍可能含有隐私信息。所属会话的主输入框在光标处插入可删除的 HTML 文件卡，
保留已有文本和附件，不发送消息，也不改动剪贴板。

```ts
pi.browser.navigate(input: { url?: string; path?: string }): Promise<BrowserState | null>
pi.browser.action(input: { action: "back" | "forward" | "reload" | "stop" }): Promise<void>
pi.browser.setBounds(hole: { x: number; y: number; width: number; height: number }): Promise<unknown>
pi.browser.setVisible(visible: boolean | { visible: boolean }): Promise<void>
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

访客页是宿主拥有的 `WebContentsView`（`persist:work-browser`）。
`setBounds` 相对调用插件视图的内容区，并被夹紧，因此访客页不能盖住聊天/输入框。
`cdp` 默认拒绝；cookie、storage、target 和网络拦截方法以 `PERMISSION_DENIED` 失败。
代理调用的会话身份来自进行中的 `plugins.execute` `sessionId`，而不是插件参数（D333 / ADR 0170）。

`getHistory` 返回由主机明确记录的条目，按最新优先排列，文本和图片按捕获时间混排。
通过 `writeText` 写入的内容，以及 Composer 用户主动粘贴事件提供的内容会被记录；主机
不会在后台轮询或重新读取系统剪贴板。连续相同内容会合并并刷新时间戳。历史只保留在
内存中，最多保留 30 天、500 条和 256 MiB；单条文本最多 100 KiB UTF-8 字节，图片
最多 50 MiB。图片统一返回 PNG 字节及像素尺寸。没有粘贴过的复制内容不会被记录。

### 服务（需要 `background.service`）
```ts
pi.services.register(service: {
 id: string // must match a contributes.services[].id
 start: (ctx: { log: (msg: string) => void }) => Promise<void> | void
 stop?: () => Promise<void> | void
}): void

pi.services.unregister(id: string): Promise<void>
```

注册是本地簿记：它记录处理程序，以便经纪人可以
打电话给他们。主机在卸载前调用 `onLoad` 和 `stop` 之后调用 `start`，并且
根据 [05-plugin-lifecycle.md](/zh-CN/spec/07-plugins/05-plugin-lifecycle) 重新启动崩溃的插件。
`start` 在一个进程内是幂等的——在已经运行的进程上进行第二次启动
服务是无操作的。

### 总线（需要 `bus.publish` / `bus.subscribe`）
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

`topic` 必须出现在 `contributes.bus.publish` 中； `pattern` 必须出现在
`contributes.bus.subscribe`。发布者被排除在自己的扇出之外。帽子
威胁模型位于 [04-plugin-security.md](/zh-CN/spec/07-plugins/04-plugin-security) §5.1 中。

### 网
```ts
pi.net.fetch(input: {
 url: string
 method?: string
 headers?: Record<string, string>
 body?: string
 timeoutMs?: number
}): Promise<{ status: number; headers: Record<string, string>; bodyText: string }>
```

`fetch` 原样返回上游响应 —— `status`、`headers`、`bodyText` —— 所以 `429`
是插件能读到的数据（`Retry-After` 也在里面），而不是被主机藏起来的错误。宿主
不重试、不限流、也不重新发起请求：遇到 `429` 之后的重试与退避是插件自己的
策略，响应头就是插件唯一能拿到的退避信号。失败的调用（`status >= 400`）在
审计里记为 `ok: false`，并在响应声明了延迟时附带它通告的 `retryAfter`（§7）。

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

需要 `net.websocket`。`connect` 会和 `fetch` 一样被严格限制在
`manifest.net.domains` 之内，`connect` / `close` 会记入审计。帧以宿主事件的
形式到达：`net:websocket:open`、`net:websocket:message`、`net:websocket:close`、
`net:websocket:error`，每个都带着持有它的 `socketId`，用 `pi.events.on` 订阅。
只有持有该套接字的那个插件会收到它们。

套接字由宿主持有，所以插件不能超过四个套接字，不能发送或接收大于 1 MiB 的帧，
也不能排队超过 4 MiB 的未发送数据；每一种都会被拒绝（`LIMIT_EXCEEDED`），或者
直接关闭连接，而不是让宿主的内存继续增长。一次 connect 会带上 `headers` 与
`protocols`，所以按连接认证的端点无需把凭证暴露给插件代码。拒绝会说明原因：
非 `ws(s)` 的 URL 或畸形的协议令牌是 `INVALID_ARGUMENT`，握手没有完成是
`TIMEOUT`，握手失败是 `CONNECT_FAILED`，套接字不属于该插件是 `NOT_FOUND`，
主机不在白名单内是 `PERMISSION_DENIED`。

### 桌面控制（需要 `desktop.control`）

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

目录中的 `session/open(sessionId)` 允许插件界面打开已有持久会话；
`session/create` 和 `agent/prompt` 仍只刷新状态，不切换当前会话。
报告 `sessionOpenActivatesWindow: true` 的宿主还会在插件面板的可信点击或
键盘操作成功打开会话后显示并聚焦主窗口。手势由隔离 preload 记录，插件参数不能自报。
宿主签发的短时、绑定插件实例的令牌可以把该交互传给面板的进程回调；
应在交互时立即调用桥接，而不是等待后续计时器。
后台插件、Agent 工具、外部 MCP 和合成 DOM 事件均不抢焦点，原有导航事件保持不变。
非法或失败的打开不会激活窗口；显示窗口失败时宿主记录错误，但仍发送导航事件。
手势只影响焦点，不放宽权限或原生确认。
单独由脚本触发的表单提交不授予交互资格。插件卸载或实例替换后，
即使会话打开仍在等待后端返回，也会撤销尚未执行的窗口激活。

这是第一方插件通往与可选启用的本地 MCP 控制平面共用同一份已审查操作目录的
网关（ADR 0203 / D370）。两份目录的差异仅在于标记为 plugin-only 的操作：六个
`session/collaboration/*` 操作可以通过该网关调用，却被刻意排除在 MCP 可见目录
之外（`tools/list`、`pi_control_describe` 以及 `asterdesk_invoke` 的枚举），
因为它们需要已认证的插件调用上下文，且渲染器没有任何变更通道。返回的目录省略
Electron 通道名，插件也永远拿不到 MCP bearer token。调用复用控制器、IPC 处理器、
生命周期检查、完成事件和审计边界；插件无法触达任意 Electron IPC。

会话读取还必须遵守插件当前的激活范围。项目限定插件通过 `session/list`
只能看到授权项目的会话；越界的 `session/get`、`session/listRevisions` 和
`session/getScratchPath` 读取以 `PERMISSION_DENIED` 失败。授权依据 Host
持久化的会话项目归属，不依赖当前窗口或运行中会话表，因此关闭会话及重启后规则不变。
无项目归属的会话对项目限定插件不可见，全局插件保留现有读取能力。
缺失归属信息不会扩大受限访问；异步读取期间发生的范围变更或取消会在返回结果前复查。
此限制不重新定义写操作或其他桌面能力。列表授权使用一次一致的持久化归属快照，
不会跨项目移动操作累积逐行查询的旧归属。

`dangerous` 操作（删除会话、更改权限模式、批准工具）需要两次答复。
`confirm: true` 是插件的知会，必须先给出（否则返回
`CONFIRMATION_REQUIRED`）。随后宿主在原生对话框中询问用户，对话框点名目录中
的操作 id、目录描述和一段参数预览；对话框绝不显示插件或模型撰写的文本，
因此一份被提示注入的转录本无法把 `session/delete` 重新包装成无害的东西。
对话框被关闭、被拒绝，或宿主没有对话框服务，都会在触达控制器之前以
`PERMISSION_DENIED` 失败。调用会连同插件 id、操作、风险等级和结果状态一起
记入日志；参数值不会复制进审计条目。

### 麦克风面板（需要 `ui.microphone`）

只有当清单声明且用户授予了 `ui.microphone` 时，隔离面板才可以通过浏览器
媒体 API 请求麦克风音频：

```ts
navigator.mediaDevices.getUserMedia({ audio: true })
```

宿主的权限处理器为该面板放行 `media` 权限，并继续拒绝摄像头和其他所有
设备权限。插件拿不到原生麦克风句柄或宿主密钥；浏览器的语音识别和语音合成
仍由页面持有。面板应提供文本回退，并通过其无障碍状态播报权限或识别失败。

### 音频（需要 `audio.capture.background` / `audio.playback.background`）

**可以调用，但本条分支尚未实现设备后端。** `pi.audio` 存在于插件宿主进程
中，恰好暴露下面这十个方法。每个方法都保留自己的权限要求：六个采集方法
（`getInputDevices`、`openInput`、`closeInput`、`getCaptureState`、
`onInputFrame`、`offInputFrame`）需要 `audio.capture.background`，四个播放
方法（`openOutput`、`writeOutput`、`stopOutput`、`closeOutput`）需要
`audio.playback.background`。没有授权时调用会被拒绝为 `PERMISSION_DENIED`，
并按权限名记入审计，与其他所有需要把关的 API 完全一致。拿到授权后宿主仍然
没有设备后端，所以每次调用都会以带错误码的 `UNSUPPORTED` 拒绝：消息是
`host api not available: audio.<method>`，审计条目是
`{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }`。八个异步
方法用这个错误拒绝；`onInputFrame` / `offInputFrame` 是无法 reject 的同步
注册辅助函数，因此它们直接抛出带同一个 `code: "UNSUPPORTED"` 的 `Error`，
而不是注册一个永远不会触发的处理器。不会有任何东西接触设备，也不会产生
任何帧。`onInputFrame` 是注册回调 —— 它不是事件名 —— 帧形状见
`packages/plugin-sdk/src/index.ts` 中的 `PluginAudioInputFrame`。等设备服务
落地后，权限和这个表面都保持不变，只有拒绝会被真实行为取代：设备由宿主
持有，插件只交换 PCM16 帧，永远拿不到设备句柄、`MediaStream`、操作系统
设备路径或 Node 流，每个插件只允许一条输入流，禁用、卸载或崩溃会停止采集
并丢弃已排队的播放。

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

### 键盘（需要 `keyboard.globalShortcut`）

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

宿主 —— 而不是插件 —— 持有 Electron 的 `globalShortcut`。插件把一个加速键
映射到自己的一条命令，由宿主完成注册、冲突检查、触发和释放；插件永远
拿不到键盘钩子、`before-input-event`、原始输入设备或按键事件流，一次触发
也只是属于该插件的一条命令。

`command` 必须已经由调用插件注册；否则以 `INVALID_ARGUMENT` 失败。被操作
系统保留、被 AsterDesk 自己当前占用（默认 `Alt+Space` 打开插件启动器、
`Alt+Shift+W` 呼出或隐藏窗口；用户改绑后释放出来的加速键可以再次被插件使用）或
已被另一个插件持有的加速键会被拒绝而不是被抢走，被拒绝的重新注册会保留原来
的绑定。拒绝是返回的结果，不是抛出的异常：
`registerGlobalShortcut` 以 `registered: false` 解析，并带 `error` 为
`SHORTCUT_CONFLICT`、`SHORTCUT_UNAVAILABLE`（平台拒绝）、
`INVALID_ACCELERATOR` 或 `LIMIT_EXCEEDED`（每个插件最多 8 条）。
`UNSUPPORTED` 和 `INVALID_ARGUMENT` 会抛出。用同一个 `id` 再次注册会替换
该条目的加速键。

每条带 `default` 的 `contributes.globalShortcuts` 条目会在插件加载后由宿主
注册，但仅当它的命令确实注册成功；没有 `default` 的条目等待
`registerGlobalShortcut` 调用。`unregisterGlobalShortcut` 删除一条条目，
未知 id 时什么都不做；`listGlobalShortcuts` 列出宿主当前为调用插件持有的
条目。禁用、卸载和崩溃时全部释放，注册 / 注销都会记入审计。

### 每轮模型上下文（`agent.modelContext`）

声明 `contributes.modelContext: true` 并获得 `agent.modelContext` 明确授权后，处于作用域内且已启用的进程插件可以导出以下钩子。

```ts
export async function onModelContext(
  input: { sessionId: string; turnId: string; projectId?: string; modelKey?: string },
  context: { signal: AbortSignal },
): Promise<{ text: string } | void> { /* bounded, low-trust supplemental text */ }
```

首次实际模型请求按 ID 排序，最多选取 8 个符合条件的插件。每个插件限时 250 毫秒，返回内容最多 4,096 个 UTF-8 字节。
空值、格式错误、失败或迟到的答复均被忽略。当前省略项目 ID，钩子收不到消息、草稿或路径。
后续步骤、重试和模型切换均复用已接受的文本，每次请求都重新检查授权、进程和激活代次。已移除的条目在本轮内不会恢复。

标记为不可信的文本块仅加入本轮最后一条用户消息发往模型的副本，不改变历史、系统指令、界面或子智能体。
独立 `agent.complete`、原生 Pi、助手协调和压缩请求不使用这些文本。
此权限不包含对话记录访问权、`session.observe`、`agent.complete` 或其他权限，也不提供跨轮次的会话上下文窗口。

## 4. 错误模型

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

所有 API 失败都会引发携带 `code` 的错误。

## 5. 事件（主机 -> 插件）

```ts
pi.events.on(event, handler)
pi.events.off(event, handler)
```

主机将事件作为单向帧推送到插件进程。今天交付：

- `bus.message` — 公交车交付，以 `PluginBusMessage` 作为单一
  论点。 `pi.bus.subscribe` 是接收这些信息的正常方式； `events.on`
查看插件持有的每个订阅的原始流。
- `workspace:changed` —— 载荷是 `workspace.get()` 的对象或 `null`，在缓存的工作区路径变化时发送：
  主文件夹的 `path` 与 `name`，以及在该文件夹属于某个项目组时的 `projectId` 与 `roots`（ADR 0263）。
  一次运行中的第一个工作区可能先不带文件夹发送一次、再带文件夹重发一次，因为项目组记录是在那次推送
  之后才读取的。
- `plugin:settingsChanged`（由插件设置页面编辑触发）
- `appearance:changed` —— 载荷是 `PluginAppearance`，在应用配色或语言变化时发送，
  因此插件进程可以像打开的面板一样实时重标文案（ADR 0280）。
- `session:modelChanged` — `{ sessionId, modelKey, thinkingLevel }`，在成功的
  `session.configure` 改变 provider、模型或 thinking level 之后发送
- `session:turnEnded` —— 载荷为
  `{ sessionId: string; turnId: string; reason: "completed" | "aborted" | "error" }`，
  在每个宿主回合的拆除结束时发送一次，位于持久化的 `session.endTurn` 尝试之后。
  “回合”指 `session.beginTurn` 创建的那个回合：一次用户提交、一次已批准的计划执行、
  或一次定时运行；排队但从未开始的项目不会产生事件。`completed`、`aborted`、`error`
  是三种终止原因。事件携带终止运行时事件本身标识的 `turnId`，而不是恰好处于活动
  状态的那个回合，因此来自更早回合的迟到事件不会结算更新的回合。投递是
  即发即忘：没有 ack，也没有重放，因此存活的已订阅插件只收到一次；与插件崩溃、
  重载或宿主退出竞态的投递不作保证。收到该事件**并不**意味着该回合的所有在途
  工具都已退出——迟到结果仍可能到达——因此插件必须按 `turnId` 串行化或以其他方式
  限定清理范围。该事件同样不需要新权限：它走既有的插件事件通道，订阅未知的事件名
  也不会报错。目前尚无任何已发布宿主会发出该事件（0.14.8 也尚未包含），因此依赖它
  的插件必须按真正包含该事件的发布版本要求，而不能假定 0.14.7 或 0.14.8。

抛出的处理程序会被记录下来，并且不会影响其他侦听器或插件。

计划活动：
- `session:activated`

## 6. 面板桥 API

新增 `themes.preview` / `themes.trial`（以及可选 SDK 方法）支持隔离合成预览与限时
保留/恢复试用，均需当前 `ui.theme`。`view.setLayout`、`view.setPlacement`、
`view.captureRegion` 由 Main 核验 sender、权限与作用域。
参数、资源限制、手势要求和现有主题兼容见[编辑界面契约](plugin-editing-surfaces.md)。

面板UI不直接获取完整的`pi`；相反：

```ts
window.pluginBridge.invoke(channel, payload?)
window.pluginBridge.on(event, handler)
```

独立的 `ui.panel` 窗口和 `contributes.views` 共用同一套桥接、权限检查和 preload。
工作面板标签页（ADR 0104）和侧栏页面都没有窗口控制区和拖拽带，
`--pi-plugin-titlebar-height` 为 `0px` 而非 `46px`。

### 侧栏页面 {#sidebar-pages}

在[视图声明](02-plugin-manifest-schema.md)中设置 `placement: "sidebar"`，例如
`{ "id": "reports", "title": "Reports", "entry": "reports.html", "placement": "sidebar", "scope": "project" }`。
宿主按视图顺序将入口列在侧栏内置入口之后。只有 `workPanel` 视图（含省略 `placement` 的旧视图）
会出现在工作面板中。两种位置都要求插件已加载、已获 `ui.view` 授权、在当前项目中激活且 HTML 入口存在。

点击入口在中央区域打开独立页面，暂时隐藏工作面板，保留原标签和当前会话。
后退和前进按 `ref`（`<pluginId>/<viewId>`）区分页面，不依赖标题。再次点击当前入口即返回上一页。
若视图不再列入侧栏，宿主会清除它的历史记录；若正在显示该页，则回到对话。

即使当前有对话，打开 `global` 侧栏页面也不携带会话 ID。`project` 或 `session` 页面缺少所需的
本地项目或会话时显示提示，不打开其他实例。页面沿用原生视图的沙箱、按插件划分的存储分区和网络限制，
出现阻塞浮层时宿主会隐藏原生视图。侧栏页面不接收对话选区或 `view:open`；`pluginViewOpen`
会以 `INVALID_ARGUMENT` 拒绝非空白的 `location`。不新增桥接方法。

### 视图实例 {#docked-view-instances}

两种位置都按 `scope` 复用页面：`global`（默认）共用一页，`project` 按项目复用，`session` 按本地会话复用。
主进程通过 `session.get`（`summaryOnly: true`）核实本地会话及其项目。没有会话时，`project` 可使用当前工作区；
无所属项目的会话不会继承工作区。

创建工作面板视图时，宿主通过入口 URL 的 `piViewOpen` 查询参数传递初始 `location`。
首次加载期间收到新位置可能会重新开始加载。加载完成后，宿主通过 `view:open` 事件发送
`{ path: string }`，不重载页面。位置的含义由插件决定，内置浏览器仍使用自己的导航通道。

### 聚焦工作面板视图 {#reveal-a-work-panel-view}

插件进程调用 `await pi.ui.revealView({ viewId: "diff", location: "src/main.ts" })`，
面板调用 `await window.pluginBridge.invoke("ui.revealView", { viewId: "diff", location: "src/main.ts" })`。
两者均请求宿主在当前本地会话中打开或聚焦本插件的标签。插件须已获 `ui.view` 授权并在当前项目中激活，
无需新权限或 `renderer.extension`。

- `viewId` 指向本插件 `contributes.views` 中的视图。只统计 `workPanel` 视图（含省略位置的视图）。
  恰好有一个时可直接调用 `pi.ui.revealView()`。`sidebar` 页面不能作为目标。
- `sessionId` 默认为当前本地会话。异步操作完成后可传入原会话 ID，避免请求过期。
  ID 不匹配或没有当前本地会话时宿主拒绝请求，不会切换会话。
- `location` 可选。宿主去除首尾空白后，拒绝超过 8192 个 UTF-16 代码单元的值。
  空白值只请求聚焦。页面加载完成后，每次传入非空位置都会触发 `view:open`，即使位置相同。

主机拥有的 preload 仅将固定通道转发到插件运行时：

| 频道 | 所需许可 |
|---|---|
| `ui.showToast`、`ui.closePanel` | 没有超出加载的面板 |
| `ui.revealView` | `ui.view` 且已在当前项目中激活 |
| `ui.notify` | `notify` |
| `ui.getNotificationPermission`、`ui.requestNotificationPermission`、`ui.showNativeNotification` | `notify` |
| `plugin.getSettings`、`workspace.get`、`app.getAppearance` | 无 |
| `app.setTheme`、`themes.upsert`、`themes.remove`、`themes.list` | `ui.theme` |
| `wallpapers.list`、`wallpapers.select`、`wallpapers.clear` | `ui.wallpaper` |
| `models.list` | `models.list` |
| `fs.readText`、`fs.stat`、`fs.readRange`、`fs.readPreview`、`fs.openDefault`、`fs.reveal`、`fs.glob`、`fs.list` | `fs.read` |
| `fs.writeText` | `fs.write` |
| `clipboard.readText`、`clipboard.getHistory` | `clipboard.read` |
| `clipboard.writeText` | `clipboard.write` |
| `shell.openExternal` | `shell.openExternal` |
| `net.fetch` | `net.fetch` |

`plugin.setSettings`、`fs.remove` 和任意 Electron IPC 未暴露。主机自己
没有实现的通道会被转发到插件的 `onPanelInvoke(channel, payload)`，
因此插件可以自定义面板 ↔ 主进程通道；没有导出 `onPanelInvoke` 的插件
会从自己的进程收到 `UNSUPPORTED`。主机支持的通道包括
`skill.list`、`skill.read`、`skill.create`、`skill.update`、`skill.remove`
和 `skill.setEnabled`。

### 面板事件（主机 -> 面板）

`window.pluginBridge.on(event, handler)` 接收主机推送的事件。宿主会把同样的
事件发给独立面板窗口和两种位置的视图，另有说明的除外。已投递的事件：

- `appearance:changed` —— 载荷是上面的 `PluginAppearance`，在应用的配色或
  语言发生变化时发送，因此面板可以实时重新着色和重新标注文案。
- `workspace:changed` —— 载荷是 `workspace.get()` 的对象或 `null`，在打开的项目变化时发送：
  主文件夹的 `path` 与 `name`，以及在该文件夹属于某个项目组时的 `projectId` 与 `roots`（ADR 0263）。
- `view:open`（仅限停靠的工作面板视图；独立 `ui.panel` 窗口不会收到）——载荷为
  `{ path: string }`，即主机要求该视图展示的 location。创建时就带 location 的视图
  已经从入口 URL 拿到它；这个事件投递的是之后的 location。
- `session:turnEnded` —— 与 §5 的插件进程事件同一载荷，在宿主回合到达终止状态
  时发送。

### 启动器触发器

在[插件清单](02-plugin-manifest-schema.md)的 `contributes.launcherTriggers` 中声明规则，例如
`{ "id": "issue", "pattern": "#[0-9]+", "title": "Open issue" }`。
全局启动器在本地检查已启用且就绪的面板。对每个插件，采用首个完整匹配去除首尾空白后查询的模式。
空文本或超过 256 个 UTF-16 码元的文本不会触发匹配。匹配项排在普通名称结果之前。
输入或确认输入法组词不会发送内容，只有按回车或点击匹配行才会将输入发送给对应面板。

页面初始化时即可同步调用 `window.pluginBridge.consumeLauncherPayload()`。
它只返回一次 `LauncherPayload = { triggerId: string; payload: string }`，下次启动前均返回 `null`。
载荷为去除首尾空白后的完整文本。已打开的面板收到不带数据的 `launcher:payload` 信号。两种情况使用同一读取函数。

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

每个面板仅在内存中保留最新的未读输入。常规打开、导航或关闭都会清空输入。宿主不会将查询写入面板 URL、启动器历史或置顶项。

### 对话记录选区

在 `workPanel` 视图中设置 `acceptsTranscriptSelection: true` 后，用户可以在当前本地桌面会话的一条消息内选取非空文本，
右键按本地化标题和图标选择目标视图。选区的 UTF-8 长度必须小于 64 KiB（65,536 字节）。
仅选中文本、打开菜单或常规打开视图都不会发送内容。

宿主按 `global`、`project` 或 `session` 范围打开或聚焦对应视图。
只有该页面接收 `view:selection`，唯一参数类型为 `PluginViewSelection = { sessionId: string; text: string }`。
应在页面初始化时注册监听器，并按纯文本处理摘录。

```js
window.pluginBridge.on("view:selection", ({ text }) => {
  document.querySelector("#excerpt").textContent = text;
});
```

加载期间仅在内存中保留最后一次待发送的选区。切换离开后立即丢弃，即使随后复用同一页面也不会恢复。
加载后宿主再次检查当前会话、`ui.view` 授权和项目激活状态，验证通过后只发送一次。过期或未授权的选区会被丢弃。

## 7. 通话审计

必须记录以下任何调用以供审核：

- fs.writeText
- fs.remove、fs.requestDirectory，以及每一次被拒绝的 fs 调用（连同路径与
  `errorCode`），还有每一次同意的答复及其被问的原因（`scope` / `rate`）
- fs.openDefault（记录 root-relative 路径以及系统打开是否成功）
- fs.reveal（记录 root-relative 路径以及文件管理器显示是否成功）
- fs.readPreview（记录 root-relative 路径以及分类后的 `kind`）
- 在agent.registerTool之后执行（包括从插件发现的工具）
  MCP 服务器）
- 网络获取
- shell.openExternal
- clipboard.read/write（可能是样品）
- clipboard.getHistory（记录返回的条目数）
-bus.publish/bus.subscribe/bus.unsubscribe（带有主题和扇出大小）
- browser.navigate / evaluate / cdp / openExternal
- 服务启动/停止/重新启动
- models.list（返回行数）
- session.getLlmContext（会话 id、消息数、truncated 标志 —— 不含转录文本）
- agent.complete（模型 key、体积、usage —— 不含提示或补全文本）

日志字段：
- 插件ID
- API
- TS
- 会话 ID？
- 好的/错误代码
- status / retryAfter（仅 `net.fetch`：已完成调用的上游状态码，以及失败调用所
  声明的 `Retry-After` —— 绝不记录整个头部集合或响应体）

## 8. 版本控制策略

- API 表面由 `apiVersion` 管理
- MVP `apiVersion = 1`
- 已弃用的 API 至少保留一个主要版本周期


## 9. 实施情况

桌面插件运行时现在实现本地和市场插件使用的 MVP 主机 API 表面：

- `app.*`、`plugin.*`、`commands.*`、`ui.*`、`workspace.*`
- `fs.readText` / `fs.readPreview` / `fs.openDefault` / `fs.reveal` /
  `fs.writeText` / `fs.glob` / `fs.list` / `fs.remove` / `fs.requestDirectory`，
  范围由 `manifest.fs` 限定（ADR 0088）
- `agent.registerTool` / `unregisterTool` / `agent.complete`
- `speech.registerAdapter` / `unregisterAdapter`（`speech.adapter.register`）

- `models.list`、`session.getLlmContext`
- `clipboard.*`、`shell.openExternal`、`net.fetch`
- `browser.*`（访客页 CDP；`browser.cdp`）
- `services.register` / `unregister`、`bus.publish` / `subscribe`、`events.on` / `off`
- `keyboard.registerGlobalShortcut` / `unregisterGlobalShortcut` / `listGlobalShortcuts`
  （`keyboard.globalShortcut`；Electron 的 `globalShortcut` 由宿主持有）
- `net.websocket.connect` / `send` / `close`（`net.websocket`；套接字由宿主
  持有，受白名单限制，有界，随插件一起释放）

`pi.audio.*` 已存在于插件宿主进程中并且可以调用：十个方法都由
`audio.capture.background` / `audio.playback.background` 把关，而这条分支没有
设备后端，所以获得授权的调用会以带错误码的 `UNSUPPORTED` 拒绝，并记入该方法
自己的审计条目（`audio.<method>`、`ok: false`）；`onInputFrame` /
`offInputFrame` 无法 reject，因此同步抛出同一个错误码。不会打开任何设备。

本机插件通知使用 Electron 主进程通知界面；
他们不会在任务通知收件箱中创建持久行，并且不会
单击激活会话。

声明性贡献没有故意与 `pi.*` 对应：技能、主题、
MCP 服务器由主机从清单中读取，因此插件无法添加
一个在运行时。

所有高风险入口点都会断言声明+授予的权限并发出审核日志行。
插件面板不再接收完整的 `pi` 对象；他们使用 `window.pluginBridge.invoke`。
