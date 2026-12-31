# 12. 插件 IPC 和主机服务

> **翻译说明：** 本页是与 [英文源规格](/spec/07-plugins/12-plugin-ipc-and-host-services) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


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

### 内置浏览器的受限登录弹窗（2026-12-31）

webview 和 native 两种后端均由主进程校验：仅当前可见且活动的 HTTP(S) 页面
可在收到真实用户输入后 5 秒内，发起显式指定 `features` 的 `new-window` 请求。
每次授权仅可使用一次，同一页面最多同时打开一个 HTTP(S) 子窗口。
普通外部链接仍经 `parseAllowedExternalUrl` 校验后交给系统浏览器。

子窗口可通过 `window.opener` 向原页面发消息并自行关闭。它沿用 `persist:work-browser`
分区，并遵守[浏览器安全策略](../05-security/01-security.md)。隐藏浏览器、切换标签页、
原页面跨文档导航或销毁时，主进程关闭子窗口并撤销未使用的授权。切回后需要重新输入。

### 从内置浏览器选择元素（2026-12-31）

主进程只为可见且持有有效 `browser.cdp` 授权的内置 `pi.browser` 工具栏处理
`browser.pickElement` 和 `browser.cancelElementPick`。启动时核对 `sessionId` 和
`tabId`，`browser:pickReady` 关联本次 `request`，仅原发送方可按该请求取消。
其他插件的同名调用仍走普通插件通道。工具栏不接收 HTML。

主进程通过 `IPC.event.composerBrowserElement` 将 `{ attachment, expiresAt }` 和一次性
消息端口传给主窗口。`attachment` 仅含 `sessionId` 和 `markup`。主输入框接受后请求以本地化
文件名保存，主进程写入会话临时目录，复核归属与取消状态后才交付文件。输入框再次核对草稿并
返回布尔值。仅确认插入才返回 `added`；取消返回 `cancelled`，拒绝则显示错误。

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

## 1. 目标

完成与插件相关的主机服务和 UI IPC，以便实现不依赖于临时约定。

## 2. 主进程服务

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

## 3. UI IPC（添加）

### 插件域
- `plugin/list`
- `plugin/detail`
- `plugin/loadDev`
- `plugin/reload` — 解析注册的插件路径，在 Electron 中重新加载它
  main，并刷新开发插件权限上限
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
- `plugin/themes` ✅ — 每个加载的插件的清理主题 CSS，用于主题
  选择器和注入的 `<style>` 元素
- `plugin/services` ✅ — 居民服务状态 (`starting` | `running` |
  `stopped` | `failed`) 加上重新启动计数，用于插件页面芯片

### commandPalette 域
- `commandPalette/search`
- `commandPalette/execute`
- `commandPalette/listRecent`

### 市场域（已实现）
- `market/search`
- `market/getDetail`
- `market/install`
- `market/checkUpdates`
- `market/applyUpdates`
- `market/listProviders`（目前为单一官方提供商）

## 4. 事件（主 → 渲染器）

- `plugin/event/changed`（installed/enabled 更改）
- `plugin/event/loadError`
- `plugin/event/permissionRequired`
- `market/event/updateAvailable`

附带的 `pluginChanged` 事件带有 `reason`，以便渲染器可以决定
重新获取的内容：`install`、`loadDev`、`enable`、`disable`、`uninstall`、`crash`、
`service`、`market.install`、`market.applyUpdates`。 `service` 在每个
监管过渡是其中最便宜的——只需要服务列表
重新加载。

## 4. 1 事件（主机→插件进程）

代理还将单向帧推送到插件的 `utilityProcess`：

```text
{ t: "event", event: "bus.message", subscriptionId, message }
```

没有回复帧，也没有背压：交付是一劳永逸的，所以
楔入的订阅者无法阻止发布者。孩子分派给处理程序
注册 `subscriptionId` 和任何 `pi.events.on` 侦听器；一次投掷
处理程序已记录，永远不会致命。这与最终使
`pi.events.on` / `off` 真实（参见
[03-plugin-api.md](/zh-CN/spec/07-plugins/03-plugin-api) §5)。

## 5. ContributionRegistry 行为

### 注册
- 密钥必须是唯一的
- 插件命令共享前缀：`plugin.<pluginId>.<commandId>`
- 插件工具前缀策略：`plugin_<pluginIdSafe>_<toolName>`（在实现中修复）

### 查询
- 命令面板仅查询已启用+加载成功的贡献
- Agent 查看已注册的工具；无论风险如何，Plan 均不会收到任何插件工具
  或授予状态

### 注销
- 删除 disable/unload/uninstall 上的所有内容，包括停止驻留
  服务、断开 MCP 服务器、删除总线订阅以及删除
  来自选择器的插件主题

## 6. RuntimeBroker 调用链

插件 API 调用：

```text
plugin runtime
 → RPC to PluginRuntimeBroker
 → PermissionGateway.check
 → Host service execute
 → audit log
 → response
```

### 6.1 实时能力的白名单名称与审计操作

代理的 `HOST_API_ALLOWLIST` 新增三个已实现的条目，全部由
`keyboard.globalShortcut` 把关：

- `keyboard.registerGlobalShortcut`
- `keyboard.unregisterGlobalShortcut`
- `keyboard.listGlobalShortcuts`

对应的审计操作是 `keyboard.globalShortcut.register`、
`keyboard.globalShortcut.unregister` 和 `keyboard.globalShortcut.trigger`
（快捷键被触发）。注册与触发的条目会记录加速键和命令；按键事件与输入文本绝不记录。

套接字能力已实现：`net.websocket.connect` / `net.websocket.send` /
`net.websocket.close` 已注册进同一份白名单，由 `net.websocket` 把关。它的审计
操作是 `net.websocket.connect` 与 `net.websocket.close`（记录插件 id 与结果，
从不记录载荷、请求头或密钥），外加被拒绝的 `net.websocket.send`；成功的
`send` 不记入审计。帧只回到持有它的插件，以宿主事件 `net:websocket:open`、
`net:websocket:message`、`net:websocket:close` 和 `net:websocket:error` 的形式送达。

音频能力的名字已注册进同一份白名单：`audio.getInputDevices`、
`audio.openInput`、`audio.closeInput`、`audio.getCaptureState`、
`audio.onInputFrame`、`audio.offInputFrame`、`audio.openOutput`、
`audio.writeOutput`、`audio.stopOutput` 和 `audio.closeOutput`。权限把关先执行：
没有授权的调用会与其他任何需要把关的 API 一样，以 `PERMISSION_DENIED` 拒绝，
并归到 `audio.capture.background` / `audio.playback.background` 名下。当前宿主
还没有设备后端，所以每个通过把关的调用都会作为 `UNSUPPORTED` 拒绝记入审计 ——
`{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }` —— 并以该错误码
拒绝；两个同步注册辅助函数 `audio.onInputFrame` / `audio.offInputFrame` 会同步
抛出它。为设备服务预留的审计操作名：`audio.input.open` / `audio.input.close`、
`audio.output.open` / `audio.output.stop` / `audio.output.close`（ADR 0257）。

## 7. PanelHost交互

- 打开面板时创建独立视图
- 传入pluginId /主题令牌
- 关闭时销毁视图和消息订阅。需要 `webContents` 身份的清理必须在窗口销毁前复制该 id；`closed` 处理程序不得在已销毁的窗口上读取 `webContents`，否则宿主会抛出未捕获的 `TypeError: Object has been destroyed`。
- preload 通过 `pluginBridge.getDroppedFilePath(file)` 暴露文件路径，但不向页面暴露 Node。面板可以把路径传给 `fs.registerDropped`；宿主会一次性消费发送方最近的拖拽记录，为 `fs.stat` / `fs.readRange` 签发单文件读取授权。

面板桥接文件通道的权限如下：

| 通道 | 所需权限 |
|---|---|
| `fs.readText`、`fs.stat`、`fs.readRange`、`fs.readPreview`、`fs.openDefault`、`fs.reveal`、`fs.glob`、`fs.list` | `fs.read` |
| `fs.registerDropped` | `fs.read` 加真实拖拽手势 |
| `fs.writeText` | `fs.write` |

## 8. 故障隔离

- 插件API超时：返回TIMEOUT
- 运行时崩溃：标记load_error，清理贡献
- 面板崩溃：只关闭面板，不卸载插件（可提示重新加载）

**实施（2026-07-29，ADR 0008）：** 经纪人居住在
`electron/main/plugin-runtime.ts` 和每个插件调用都是对
插件自己的 `utilityProcess`。预算：加载 15 秒，生命周期挂钩 5 秒，命令 30 秒，
工具 110 秒（根据 host-core 的 120 秒工具预算）。进程退出经纪人
使用 `PLUGIN_CRASHED` 拒绝挂起的调用，取消注册该插件的命令
和工具，关闭其面板，写入 `plugin.crash` 审核条目，并发出
toast 加上 `pluginChanged` 到渲染器。

## 9. 验收

1.插件列表IPC有效
2.命令面板IPC可以执行插件命令
3. Start/stop 触发贡献 registration/deregistration
4. 市场 IPC 在模拟提供商下端到端运行（后来的里程碑）

## 附录：代理工具调度协议（M5实现）

插件代理工具在桌面运行程序 (Electron main) 中执行，而
权限门和结果信封保留在 host-core 中：

1.模型调用`plugin_<pluginIdSafe>_<toolName>`； sidecar 转发它
   像任何内置工具一样托管 `tools.execute`。
2. host-core 首先解析持久操作模式。在 Agent 中，它运行
   正常权限流程（风险、会话授予、120 秒超时），然后发出
   通知 `plugins.execute`
   `{ executionId, sessionId, toolCallId, toolName, args, turnId }`。`turnId` 是
   运行时回合身份，原样转发，以便插件工具上下文能与
   `session:turnEnded` 事件对应。
3. Plan 调用在主机策略步骤失败并显示 `PLUGIN_DISABLED_IN_PLAN`；他们
   永远不会达到 Electron 或插件运行时。 Agent 呼叫继续
   Electron主要执行注册的插件工具JS并通过RPC应答
   `plugins.resolveExecution` `{ executionId, ok, content, errorCode? }`。
4. host-core 解析待执行并返回一个标准
   `ToolsExecuteResult` 到 sidecar。调度超时映射到
   `TOOL_TIMEOUT`； unknown/unloaded 工具映射到 `TOOL_NOT_FOUND`。

面向模型的注册表根据提示获得插件工具：已注册主要通道
defs（`fullName`、描述、JSON 架构参数）到 `agent.prompt`，以及
运行时将它们保存在延迟目录中，而不是序列化每个
架构到第一个请求中。该模型通过加载匹配的插件工具
本地 `ToolSearch` 工具；下一轮接收选定的模式并
然后使用上面相同的主机 permission/dispatch 路径。协议涵盖
烟雾场景 E2E-024 和运行时加载场景 E2E-008a。

从插件的 MCP 服务器发现的工具会进入相同的注册表
`plugin_<pluginIdSafe>_<serverId>_<toolName>`，所以上面的步骤1-4不变；
只有步骤 3 内部有所不同，转发到 MCP 客户端而不是插件 JS。

技能使用单独的、更简单的路径。目录（id、名称、描述）是一部分
在基本系统提示符中，`Skill` 模式本身被推迟到后面
`ToolSearch`，其主体由 Electron main 的本地 `Skill` 工具获取
直接服务——sidecar从不保存技能文本和技能文档
仅当模型需要时才到达模型 (D174/D185)。
