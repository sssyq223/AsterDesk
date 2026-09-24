# v0.15.1 本地定制迁移交付

## 交付状态

- 工作树：本文件所在 `migration-v0151/`。这是完整源码迁移，不是已打包的安装程序，也没有切换正在运行的应用。
- 基础：上游 `v0.15.1` / `515620a4b7f6ce90df256e28d10d95957df16792`。归档 SHA-256：`2f9915ede30079acf61e0b5babf8233c55c6522b95dc54eb52c9ab25ede4c799`。
- 上游归档中的 1970 个非排除文件全部存在；缺失 0，迁移冲突标记 0。完整逐文件 SHA-256 在 `verification/upstream-integrity.json`。
- 46 个 tracked 本地修改全部处理，2 个启动脚本全部纳入；18 个文件的 22 个冲突块全部解决。3 个不安全/重复的本地修改最终采用上游版本，43 个原定制文件仍有定制差异；额外调整 8 个相关上游测试，并新增 1 个迁移回归测试。
- 最终 `pnpm typecheck`（含递归 JS 构建及 Electron-Vite 构建）通过；相关桌面测试 220/220、agent-host 48/48、provider-retry 28/28 通过。
- **全量桌面测试不是全绿**：2416 个测试，2361 通过、50 失败、5 跳过。50 个失败名称均在同环境上游对照中复现；详见下文，不把这些失败隐藏或算作通过。

## 实际迁移策略

1. 从预检归档完整展开上游源码；不从旧项目整目录覆盖。跳过 `vendor-bin/`、`setup-backups/`、`node_modules/`；未复制 D 盘依赖或用户数据。
2. 使用预检已经生成的文件级三方结果：base 为旧 HEAD `ddf6360a5303c439f9ddabc94830abf5da3cc49a`，current 为 48 个快照，upstream 为指定提交。没有运行仓库 merge/rebase，没有应用 patch 命令。
3. 无文本冲突的定制并非直接认定兼容：继续修正重复队列编辑函数、重复编辑按钮、已删除模块的导入、权限放行补丁和失败重排补丁。
4. 冲突采用最小块级取舍：开发隔离、队列排序/编辑、侧栏方形控件取上游；消息样式和侧栏测试保留双方新增内容；语言包只迁移 thinkingLevels，不复活上游已经移除的 permission 文案键。
5. 新面板控件保留上游 control-gap 和透明按钮样式；本地全局 X 位于 header 正常布局，因此不再为隐藏的外部 toggle 预留空白。
6. 检查出铃铛移到顶部后，旧弹窗仍向上定位的语义问题：修为在按钮下方展开，并按剩余窗口高度限制弹窗。保留 portal、键盘导航、焦点恢复和未读状态播报。
7. 恢复上游插件页入口；不迁移旧补丁把插件按钮错误导向 Settings/General 的行为。侧栏顶部搜索、新对话、铃铛点及折叠后备用入口保留。

## 功能与安全取舍 / 验证

| 项目 | 实际结果 | 验证 |
|---|---|---|
| 开发数据隔离 | 唯一 Electron 路径入口为上游 applyDevelopmentUserData；start-dev 只设 ASTERDESK_DEV=1，不强设业务目录而绕过默认实例锁 | development-profile + migration-customizations；typecheck |
| 队列编辑/排序 | 使用上游 store 编辑 id、空草稿保护、promoted 锁定和上下移动；删除本地重复直接删除/恢复回调及按钮 | 队列相关桌面测试、agent-host/turn-queue tests |
| 左侧搜索/新对话 | 保留 primary actions；收起侧栏时仍有 topbar 搜索/新对话入口 | sidebar-navigation、app-store-sidebar |
| 顶部铃铛未读点 | 不显示数字；屏幕阅读器仍有未读状态；弹窗向下且高度受限 | notification-center、migration-customizations；未做视觉运行验证 |
| 面板 tab X、全局 X/max | tab X 常显，global X 和 maximize 同行；关闭行为仍由上游 store 控制 | work-panel、window-menu |
| 模型显示 | catalog/别名/可读名字只影响显示，不修改 wire model ID | composer-models、composer-model-thinking-menu |
| thinking 中文 | low=轻度、medium=中、high=高、xhigh=极高；保留七档键，繁中 low=輕度 | composer-models；其余语言类型检查 |
| 图片 | 小缩略图、download/close 灯箱、composer 图片预览；保留上游图片读取缓存/安全边界 | message-image-display、composer-image-attachments、migration-customizations |
| 原生 Ctrl+C | Windows/Linux 保留隐藏 Edit role 菜单，原生选区复制可用；不恢复可见菜单 | window-menu；未启动应用测试系统剪贴板 |
| 更新通知 | UpdateBanner 返回 null；手动更新 API、设置页和 release notes 保留 | auto-update、icon-tooltip、migration-customizations |
| 本地显示/滚动样式 | 保留稳定布局、实时流同步投影、间距、thinking 默认折叠等定制 | thinking-ui、transcript-scroll、interaction-performance、session-switch-performance |
| 上游新增功能 | 完整源码为基；保留 turn-process、hosted-search、新队列操作、插件入口等 | 1970 文件完整性核验、turn-process、JS 构建/类型检查 |
| 失败 requeueFront | **不迁移**旧失败后重新入队但 turn.status=failed 的补丁；turn-queue 回到上游逻辑，不产生不可操作的幽灵队列项 | migration-customizations、agent-host 48 tests |
| 权限放行 | **不迁移**切 auto 后遍历 pending 并无条件 allow-session；恢复上游 result.session 空值保护 | migration-customizations、typecheck |
| IME 与 Ctrl+Enter | isComposing/keyCode229 在所有 Enter 快捷键前返回；非 IME Ctrl/Cmd+Enter 保留 | composer-ime、migration-customizations |
| 重试延时 | 保留 5000ms 初始基数及上游 25% jitter、Retry-After/最大延时规则；修正旧测试误写的 7500 为 6250 | provider-retry 28 tests；**不承诺 ≤5 秒** |
| 协作取消 | 保留按 sessionMessageId 中止正在运行的直接提交消息 | agent-host 新增取消测试 |

## 46 + 2 逐文件处置

缩写：`A=apps/desktop/`，`P=packages/`。每个文件最终哈希、预检分类和冲突块数见 `verification/local-migration-manifest.json`（48 项）。

| 文件（前缀如上） | 处置 |
|---|---|
| A electron/main/application-menu.ts | 隐藏原生 Edit roles |
| A electron/main/bootstrap/window.ts | 保留上游实现和原生 Edit 注释 |
| A electron/main/index.ts | 冲突取上游开发隔离；最终与上游 LF 相同 |
| A electron/main/ipc/session-ipc.ts | 拒绝旧自动权限放行；最终与上游 LF 相同 |
| A src/components/Composer.tsx | 模型显示/布局定制 + 上游队列编辑，移除重复函数 |
| A src/components/ConversationTopbar.tsx | 折叠备用入口 |
| A src/components/NotificationCenter.tsx | 未读点及顶部弹窗定位修正 |
| A src/components/Sidebar.tsx | 顶部入口/铃铛、上游方形按钮；恢复插件路由 |
| A src/components/UpdateBanner.tsx | 隐藏自动横幅 |
| A src/components/workpanel/WorkPanel.tsx | 全局关闭与最大化 |
| A src/features/app/AppShell.tsx | 去重标题新对话、面板关闭布局、折叠备用入口 |
| A src/features/app/chrome.tsx | 折叠入口保留 |
| A src/features/chat/composer/ComposerInput.tsx | Ctrl/Cmd+Enter 保留，但 IME 优先 |
| A src/features/chat/composer/ComposerModelPicker.tsx | 可读名称/本地化 thinking |
| A src/features/chat/composer/ComposerStatus.tsx | 图片预览 + 上游 edit/move；去重复编辑按钮与已删导入 |
| A src/features/chat/composer/hooks/useComposerSubmit.ts | blocked 状态 toast 保留 |
| A src/features/chat/transcript/ActivityGroup.tsx | 本地默认折叠；保留上游 compact/hosted-search |
| A src/features/chat/transcript/AssistantTurn.tsx | 元信息/比较器定制并入上游 |
| A src/features/chat/transcript/hooks/useTranscriptScroll.ts | live 同步投影，settled history 可 deferred |
| A src/features/chat/transcript/shared.tsx | 可读模型名、图片灯箱、thinking 摘要 |
| A src/lib/assistant-turns.ts | 本地比较逻辑并入上游 |
| A src/lib/composer-models.ts | 可读名字与本地化 thinking helper |
| A src/styles/base.css | 本地样式与上游合并 |
| A src/styles/chrome.css | 铃铛顶部样式；去过期注释 |
| A src/styles/composer-menus.css | 本地菜单样式与上游合并 |
| A src/styles/composer.css | 本地 composer 样式与上游合并 |
| A src/styles/messages.css | 保留本地灯箱/稳定性及上游 turn-process/hosted-search |
| A src/styles/work-panel.css | tab X 常显、全局 X；保留上游 control-gap/透明 max |
| A test/composer-models.test.mjs | 中文 low 断言更新为轻度 |
| A test/sidebar-navigation.test.mjs | 双方测试都保留 |
| A test/thinking-ui.test.mjs | 默认折叠断言匹配本地选择 |
| A test/window-menu.test.mjs | 原生 Edit 验证保留 |
| A test/work-panel.test.mjs | 本地关闭断言与上游间距断言合并 |
| P agent-host/src/agent-host.test.ts | 协作消息取消测试保留 |
| P agent-host/src/agent-host.ts | 保留取消；拒绝 unsafe requeue |
| P agent-host/src/turn-queue.ts | 最终与上游 LF 相同 |
| P agent-runtime/src/provider-retry.test.ts | 5s 基数/25% jitter 的期望修正 |
| P agent-runtime/src/provider-retry.ts | 初始基数 5000ms |
| P i18n/src/locales/de/index.ts | 仅保留新增 thinkingLevels |
| P i18n/src/locales/en/index.ts | 同上 |
| P i18n/src/locales/es/index.ts | 同上 |
| P i18n/src/locales/fr/index.ts | 同上 |
| P i18n/src/locales/ko/index.ts | 同上 |
| P i18n/src/locales/tr/index.ts | 同上 |
| P i18n/src/locales/zh-CN/index.ts | thinkingLevels，low=轻度 |
| P i18n/src/locales/zh-TW/index.ts | thinkingLevels，low=輕度 |
| start-dev.bat | 采用上游开发 profile，未执行 |
| start-portable.bat | 保留旧便携启动脚本，未执行；注意仍指向 0.14.8，见待办 |

另外调整 8 个上游测试：app-store-sidebar、auto-update、composer-send-state、icon-tooltip、interaction-performance、message-image-display、notification-center、session-switch-performance；它们原来的源码断言与明确保留的定制冲突。没有删掉测试套件或跳过失败测试。新增 `A test/migration-customizations.test.mjs` 覆盖安全取舍和跨文件集成。

## 验证环境、命令、结果

- Node `v25.4.0`，pnpm `11.18.0`（按上游 packageManager），依赖按上游 frozen lockfile 全新安装。
- npm cache、pnpm store、临时目录全部放在 session scratch；未复用/复制 D 盘 node_modules，未向 D 盘存储写入依赖。
- 安装：`pnpm install --frozen-lockfile --ignore-scripts --store-dir <session-scratch>/pnpm-store`。通过；未运行 postinstall，pi-plugin 在首次 build 前缺 dist 的 bin 提示已保留在安装日志。
- 最终根目录 `pnpm typecheck`：通过。脚本先递归 build（包含 Electron-Vite main/preload/renderer），再递归 typecheck；构建有通常的 >500kB chunk 警告，不是错误。
- 桌面相关测试：从 `apps/desktop` 执行 `node --test --test-reporter=tap`，21 个文件，220/220 通过。文件列表见下一段及日志。
- `pnpm --filter @asterdesk/agent-host test`：4 文件、48/48 通过。
- `pnpm --filter @asterdesk/agent-runtime exec vitest run src/provider-retry.test.ts`：28/28 通过。
- 最终全量桌面：从 `apps/desktop` 执行 `node --test test/*.test.mjs`；2416 tests，2361 pass，50 fail，5 skip，退出 1。失败包括 Windows 上的 POSIX/macOS/SSH/符号链接/权限假设、OAuth 测试、logger/导入布局等。逐项错误在 `verification/migration-desktop-final.log`，不以推测替代错误记录。
- 同环境上游对照：另在 scratch 完整展开未修改上游源码，junction 到 scratch 已安装依赖；2387 tests，2330 pass，52 fail，5 skip。最终迁移的 50 个失败名称全部在对照中出现；对照额外两个套件无法加载（mcp-market-panel/skill-market-panel）。对照共用依赖及 workspace 构建产物，不是独立安装/独立发布基线，因此这只证明同环境名称级复现，不证明所有失败均无害。差异清单见 `verification/desktop-failure-comparison.json`。
- 未运行 Rust host build/test、全量 agent-runtime tests、安装包打包、E2E/视觉验证、两个启动脚本；没有启动或重启应用。

220 个相关测试的 21 文件：`composer-models`、`sidebar-navigation`、`thinking-ui`、`window-menu`、`work-panel`、`development-profile`、`composer-ime`、`composer-model-thinking-menu`、`composer-image-attachments`、`queued-turn-finalization`、`turn-process`、`transcript-scroll`、`migration-customizations`、`app-store-sidebar`、`auto-update`、`icon-tooltip`、`notification-center`、`message-image-display`、`composer-send-state`、`interaction-performance`、`session-switch-performance`（均为 `apps/desktop/test/*.test.mjs`）。

## 安全核验

- D 盘 48 个源文件与预检 snapshot-manifest SHA-256 全部一致。
- 旧 HEAD 仍为 `ddf6360a5303c439f9ddabc94830abf5da3cc49a`；`.git/index` SHA-256 `6a5183011cc5c86cc92c80d9592984901f1edce07afd5dace256732abb079d1e`、`.git/config` SHA-256 `05becdb83bb897f6103c8d91439e2e9092144edf5b3955a746fce4975c12bfdc` 均与预检一致。
- 未修改原项目、用户业务数据、仓库历史、remote；未 commit/push/merge/rebase。只读 git 查询设置 `GIT_OPTIONAL_LOCKS=0`。
- 源码完整性逐文件哈希不包括生成的 node_modules/out/dist；没有把构建缓存当成上游源码。未校验 D 盘所有未修改文件，安全声明范围如上。

## 明确待办 / 交付注意

1. **失败提示词可靠重试/恢复**：暂采用上游失败终结行为，未实现完整 retryable 队列状态机、存储顺序恢复、promoted 解锁、持久化重放与 UI 错误展示。旧 requeueFront 补丁明确舍弃；不要把它加回来冒充已完成恢复。
2. **权限模式变更后的 pending 请求处理**：不自动批准已有权限请求。需要完整的权限类型/会话/主体/策略验证方案和测试后再实现。
3. **延时上限需求**：当前首次无 Retry-After 延迟为 5000–6250ms，后续指数退避并受上游 30s 上限约束；不是“总是 5 秒内”。如果需要硬上限，另行定义 Retry-After 优先级和抖动规则。
4. **便携脚本**：`start-portable.bat` 仍只启动 `vendor-bin/AsterDesk-Portable-0.14.8.exe`，不含本次新源码，也不是 0.15.1 启动器。排除目录未复制，所以在本交付中会正常报缺文件；需另取得/构建正确版本并明确调整后才能使用。未伪造 0.15.1 exe。
5. **运行和视觉验证**：应用启动被禁止，尚未实测灯箱焦点/Escape/屏幕阅读器、顶部铃铛多尺寸、面板边界、Windows 原生 Ctrl+C、真实模型/权限/重试。灯箱保留旧 download/close 行为，没有宣称完善的模态焦点管理。
6. **全量验证未绿**：保留 50 个复现失败和日志；后续在具备对应平台/环境的隔离实例复测。没有为了全绿修改无关功能或屏蔽这些测试。
7. **D 盘交付已完成**：主 agent 已从校验通过的源码归档解压至 `D:\asterdesk-v0.15.1-custom`，并整理根目录。未复制 node_modules、构建 out/dist、vendor-bin 或 setup-backups。未创建 Git 提交或远程配置。原 `D:\asterdesk` 的 48 个修改文件在交付时再次核验，全部保持不变。

所有日志/清单均在 `verification/`；源码专用归档及其 SHA-256 位于本目录外的同一 session scratch。安装依赖和生成构建产物保留在 scratch 工作树，仅供审查，不属于源码归档。

## 主代理补充审查

- 代码审查指出队列取消与派发之间仍有竞争风险，以及持久化删除失败时内存/磁盘队列不一致风险。尚未做针对性运行复现，应作为稳定发布前可靠性验收项；相关现有单元测试通过不代表覆盖了这些竞争情形。
- 发布前必须明确禁用原作者更新通道或配置自己的更新源。仅隐藏 UpdateBanner 不等于关闭后台更新；本次不发布安装包。
- 聊天、模型账号和正式版数据没有复制或迁移，两个启动脚本尚未在此 D 盘新路径实测。请勿将源码迁移完成理解为稳定版升级完成。
