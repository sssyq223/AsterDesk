# 私人助理：环境身份与任务目录分离

## 本轮实现

- 每个当前资料目录维护一个持久的 primarySessionId。侧栏进入不依赖当前项目，也无需先打开项目；切换项目和重启复用同一助理。
- The environment assistant is created without a project directory, matching the working package. Existing project-bound identities are retained as-is; neither identity form authorizes a task workspace.
- 新助理提案和任务登记必须明确 projectPath；控制器核对已登记项目，聊天与任务面板确认卡展示该目录。含糊时先询问，不默认将工作放到助理内部目录。
- AssistantStatus 提供有上限的已登记项目元信息。目录发现不是文件扫描，不读取整个会话历史。既有候选工作会话匹配继续按任务目录进行。
- 只有可信桌面任务授权入口且来源为 Host 登记助理时，才接受独立任务目录。插件入口不允许目录覆盖；派工从持久授权读取目录，不从本次派工载荷取得。错项目复用、同一任务编号更换目录仍拒绝。
- 助理继续禁止直接执行文件、终端等工作。权限上限、到期、投递预算、模型锁定与独立评审等保护保留。
- 根据实际窗口反馈移除常驻顶部环境栏、临时星形图标及大块示例卡，欢迎页复用现有品牌图标和首页布局。删除助理独立的 composer-dock 宽度覆盖；高级设置回到工具栏，普通会话不变。
- 环境首次确认通过原生 modal dialog 呈现，按助理会话标识保存 renderer localStorage 偏好；确认后不常驻，可在「任务与汇报 → 助理设置」维护。清理本地偏好后会重新询问；仅支持这台电脑，云电脑禁用且标注未接入。这不是 Host 授权或云环境绑定。

## 兼容和边界

旧项目助理的会话、登记和任务记录保留，不删除、不合并聊天历史；新统一入口另建固定助理。旧任务保留原授权目录，原面板仍能查看记录。当前尚未把旧助理的长期记忆及全部任务摘要自动迁移到新助理聊天上下文。

当前任务仍须选择已登记项目；尚未实现自动创建任意新项目目录、云电脑接入、跨设备身份同步、自动模型故障转移，也不表示整夜自主执行已通过验收。电脑关闭或休眠不能继续执行。默认聊天不等于免确认授权。

### Version-1 ledger compatibility

The controller accepts a session identity without `projectPath`; if supplied, the path must be a non-blank string. Identity lookup uses the authoritative Host registry, independently of the scheduling ledger. After successful Host identity migration, corrupt scheduling files neither block ordinary session launch nor downgrade assistant restrictions. Scheduling still fails closed on corrupt ledgers and never clears or rewrites them on read. The first failed legacy identity import remains fail-closed. Task listing remains source-session scoped; proposals without a resolvable task project are rejected before candidate lookup. Primary-assistant task creation still requires an explicit, authorized project. This compatibility rule does not grant identities from task files or alter message deletion.

Regression coverage uses scratch-only ledgers, both identity forms, invalid provided paths, corrupt structures, and the production session-launch resolver with mocked Host/provider dependencies. Packaged send/delete acceptance and real-model execution remain separate.

## 验证

- 桌面 TypeScript 类型检查。
- 控制器、任务内核和助理轮次回归；新增无项目入口、跨项目/重启复用同一身份，以及缺失/未知项目拒绝测试。
- Host 原有任务授权测试。
- assistant-controller-host-check.mjs：真实 Host 隔离资料目录；无项目创建、持久身份与直接执行拒绝、跨目录授权派工、错误目录复用/替换及普通会话冒用拒绝。
- assistant-chat-browser-check.cjs：真实任务确认组件搭配 mock API；确认、失败重试、事件更新和会话隔离。
- assistant-identity-browser-check.cjs：真实环境确认/维护和欢迎组件、真实首页及输入框 CSS，配合外壳与输入框 markup fixture；验证首次确认、重载记忆、保存失败、维护入口，以及 560/1000/1440px 下新对话与助理的首页/聊天输入框边界一致。不是完整 ChatSurface/Composer 交互或 Electron E2E。

本轮没有真实模型调用、完整 Electron 端到端或长时间运行测试，没有打包或修改桌面快捷方式。
