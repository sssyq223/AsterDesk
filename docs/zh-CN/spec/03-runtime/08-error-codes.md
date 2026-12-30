# 08. 错误代码

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/08-error-codes) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


> 事实来源：`packages/shared/src/errors.ts` (`ErrorCodes`)。代码在
> §3.7 被保留（在发布之前记录）；其他一切都是实时的。

## 1. Goal

提供一种稳定的错误词汇表：

- Renderer 用户界面
- Electron IPC
- Rust 主机 RPC
- Node pi sidecar 桥

## 2. 错误对象

```ts
type AppError = {
  code: string            // stable machine code, e.g. TOOL_DENIED
  message: string         // English UI/default message
  details?: unknown
  retriable?: boolean
  source?: "renderer" | "electron" | "host" | "agent" | "plugin"
  causeCode?: string      // nested/transport code if mapped
  traceId?: string
}
```

规则：

1. `code` 一旦发布就不可更改
2. `message` 为英文源文本（i18n 键可单独映射）
3. UI 应该更喜欢从 `code` 派生的 i18n 密钥（如果可用）

桌面测试套件（`apps/desktop/test/error-code-registry.test.mjs`）会验证
`ErrorCodes` 的每一项都出现在本文档中，并且 host-core 从其 RPC 调度器和原生
工具发出的每一个 `errorCode` 都已注册；§3.7 中的保留代码在有实现发出它们
之前，刻意不出现在 `ErrorCodes` 里。

## 3. 代码注册

### 3. 1 应用程序/协议

| 代码 | 可重审的 | 意义 |
|---|---|---|
| `PROTOCOL_MISMATCH` | 不 | handshake/protocol 版本不匹配 |
| `HOST_UNAVAILABLE` | 是的 | Rust 主机不是 running/reachable |
| `HOST_RPC_TIMEOUT` | 否 | 宿主已接收的请求超过时限。重试前须先确认操作结果 |
| `HOST_OVERLOADED` | 是的 | 绑定主机 RPC/tool 容量已满；背压后重试 |
| `AGENT_UNAVAILABLE` | 是的 | pi sidecar 不是 running/reachable |
| `APP_DEGRADED` | 是的 | 应用程序以有限的功能运行 |
| `INTERNAL` | 也许 | 意外的内部故障 |
| `UNKNOWN_ERROR` | 否 | 无法确定来源；停止自动重放提供商请求，而不将问题归咎于服务 |
| `INVALID_ARGUMENT` | 不 | 请求 schema/args 无效，包括错误 file/directory 类型的本机工具路径 |
| `INVALID_PARAMS` | 不 | host-core RPC 参数校验失败（数字码 `1002`）；sidecar 和渲染器原样透传 |
| `UNAUTHORIZED` | 不 | capability/auth 边界拒绝呼叫 |
| `NOT_FOUND` | 不 | 未找到实体 |
| `SESSION_NOT_FOUND` | 不 | 会话作用域的 RPC（包括 `tools.execute`）点名了主机没有的会话；未知 id 永远不会继承全局工作区 |
| `SESSION_GET_FAILED` | 否 | 主机无法读取会话上下文；应检查持久化诊断，而不是重放提供商请求 |
| `PERMISSION_DENIED` | 否 | 主机身份或权限策略拒绝了该操作 |
| `CONFLICT` | 也许 | 状态冲突/资源繁忙 |
| `UNSUPPORTED` | 不 | 该操作在此界面上没有实现，例如没有桌面窗口时的受信任扩展提示（规格 16 §9） |
| `FORBIDDEN` | 不 | RACP：主体的角色不允许该方法（规格 19 §13） |
| `METHOD_NOT_FOUND` | 不 | RACP：此 Host 上未知的方法，例如没有 Gateway 时的 `host/list` |
| `IDEMPOTENCY_CONFLICT` | 不 | 队列或回合的幂等 key 以不同输入被重用（D386） |
| `CURSOR_EXPIRED` | 不 | RACP：回放游标早于保留窗口；从快照重新订阅 |
| `CLIENT_TOO_SLOW` | 是的 | RACP：客户端落后于事件流并被断开 |
| `APPROVAL_EXPIRED` | 不 | RACP：审批期限在回答到达前已过 |
| `APPROVAL_STALE` | 不 | RACP：审批已被处理或属于更早的回合 |
| `PAYLOAD_TOO_LARGE` | 不 | RACP：帧超过协商的大小上限 |
| `TIMEOUT` | 是的 | 通用超时 |
| `NETWORK_POLICY_BLOCKED` | 不 | 主进程公网策略守卫拒绝了一次抓取,因为它**判定了**目标：URL 未通过公网 HTTPS 语法检查,或本地 DNS 解析返回了策略判定为非公网的地址——其中包括本地代理生成的 fake-IP 占位地址（ADR 0243）。仅桌面端使用；拒绝即判定,因此在地址改变前重试不会成功。本地解析完全没有返回答案时改用 `NETWORK_RESOLVE_FAILED`（issue #419）。 |
| `NETWORK_RESOLVE_FAILED` | 是的 | 主进程公网策略守卫无法判定目标主机：本地 DNS 解析没有返回答案,或在返回前抛错。请求仍与策略拒绝一样被拒,但没有判定任何地址,因此任何界面或日志都不得把它描述成地址校验的判定结果。与 `NETWORK_ERROR` 不同,后者是请求本身的失败。可重试：当解析器或代理开始应答同一主机时,同一请求即可成功（ADR 0243,issue #419）。 |
| `HOST_SHUTTING_DOWN` | 是的 | 主机收到 EOF 正在排空；调用被拒绝而不是被启动 |
| `RATE_LIMITED` | 是的 | 某个按调用方计的主机预算（插件会话导入、批量操作）在其窗口内被超出 |
| `LIMIT_EXCEEDED` | 不 | 载荷超过固定的主机上限（条目数、字节数或 64 MiB 的 NDJSON 请求行）并被拒绝 |

`HOST_UNAVAILABLE` 是为丢失或损坏的主机 process/transport 保留的，
不是普通的入学压力。 RPC 容量返回 `HOST_OVERLOADED`，并且
由于操作系统暂时无法启动而无法启动的 shell
进程资源返回 `PROCESS_RESOURCE_EXHAUSTED`。主机核的控制
stdio 与 Tokio 的动态阻塞池隔离，因此后一种情况
不会将临时线程压力转变为主机进程退出。

### 3. 2 Agent/会话

提供商分类保留已知应用错误代码，并优先使用已捕获的 HTTP 状态，而不是正文关键词。
已识别的本地异常分类为 `INTERNAL`，禁用自动重试。未知失败以终止性的 `UNKNOWN_ERROR` 结束。
取消必须有中止信号、错误或规范的内部取消消息作为依据；提供商提到上游 abort 不代表用户取消。

| 代码 | 可重试 | 含义 |
|---|---|---|
| `PROVIDER_REQUEST_INVALID` | 否 | 提供商拒绝了请求参数或不受支持的请求；无正文的 400/422 可以获得现有的一次输出上限修复 |
| `PROVIDER_ENDPOINT_NOT_FOUND` | 否 | HTTP 404 且没有明确的模型缺失证据；检查端点/API 配置 |
| `PROVIDER_QUOTA_EXHAUSTED` | 否 | HTTP 402 或余额/配额明确耗尽，包括 HTTP 429 上的 `insufficient_quota` |
| `NETWORK_CONFIGURATION_ERROR` | 否 | 证书验证或代理认证/配置失败；不得绕过证书或回退为直连 |

HTTP 413 使用 `PAYLOAD_TOO_LARGE`，除非提供商明确指出上下文或 token 溢出。
HTTP 404 只有存在模型证据时才使用 `MODEL_NOT_CONFIGURED`。HTTP 认证状态优先于正文中的网络措辞。
已知的瞬时网络错误、HTTP 408/409、限流及临时网关故障保留有界重试。
不受支持的 HTTP 4xx 和 501/505 不重放。桌面错误分类映射稳定代码及 HTTP 诊断，而不是原始消息关键词；
应用失败、压缩失败和突变保护绝不重新标记为提供商失败。原生通知使用相同的本地化代码说明。
这些变化不改写历史错误记录。

| 代码 | 可重审的 | 意义 |
|---|---|---|
| `AGENT_BUSY` | 不 | 会话已经有活动轮次；运行中的子智能体从不让会话保持忙碌——Stop 会中止它所取消回合的委托，父级终态错误会中止残留委托（D602、D352） |
| `AGENT_NOT_FOUND` | 不 | 会话丢失 |
| `TURN_NOT_FOUND` | 不 | 使 id 无效 |
| `TURN_ABORTED` | 不 | 回合被 user/system 中止 |
| `MODEL_NOT_CONFIGURED` | 不 | 未选择可用模型，或提供商因未知而拒绝所选模型 |
| `PROVIDER_ERROR` | 视情况 | 已确认的上游故障；临时网关故障获得有界重试，不支持的协议响应（如 501/505）保持终止性 |
| `PROVIDER_UNAUTHORIZED` | 不 | bad/missing 提供商凭证 |
| `PROVIDER_RATE_LIMITED` | 是 | 提供商限流；运行时在请求准备和流式阶段合计静默重试，最多连续二十次，之后才发出终态事件 |
| `CONTEXT_TOO_LARGE` | 不 | 恢复后 prompt/context 仍超出安全模型预算、发生第二个提供程序溢出或禁用自动恢复 |
| `CONTEXT_COMPACTION_FAILED` | 不 | 自动保留尾部恢复无法准备、持久或适合检查点，或手动检查点摘要生成/持久追加失败；受保护的下一个提供程序请求不会启动 |
| `STREAM_FAILED` | 是 | 提供商流在完整响应前被终止、提前关闭或以其他方式结束；终态事件之前最多连续重试二十次 |
| `EMPTY_MODEL_RESPONSE` | 是的 | 模型在没有工具调用且没有可见文本的情况下结束了两次：一次是流式传输，一次是在自动重新运行后；对 Host 账本完成通知的第一条回复除外（规范 02-agent-runtime §5e、D446） |
| `GOAL_COMPLETION_REQUIRED` | 是 | 已批准的 Goal 耗尽有界续行预算，却没有通过 `CompleteGoal` 证据审核；执行被中断，而不被记录为完成（规格 02-agent-runtime §5e.2） |
| `GOAL_ACCEPTANCE_CRITERIA_MISSING` | 是 | 已批准的 Goal 没有可解析的验收标准章节，无法安全审核完成情况 |
| `GOAL_COMPLETION_AUDIT_INVALID` | 是 | `CompleteGoal` 遗漏、重复了某个已批准标准，将其标为未满足，或未提供具体证据 |
| `GOAL_PROGRESS_INVALID` | 否 | Goal 进度检查点缺少执行身份、回合尝试或受支持的进展结果 |
| `MEMORY_MANAGEMENT_FAILED` | 否 | 主机拥有的记忆管理失败；重试前应检查返回的错误和当前状态 |
| `MEMORY_RECONCILIATION_REJECTED` | 否 | 宿主拒绝了 `memory.compactionReconcile` 请求。重试前请检查请求和当前记忆状态 |
| `PROMPT_ENHANCEMENT_EMPTY` | 不 | 一次性增强模型没有返回任何文本 |
| `SPEECH_NOT_CONFIGURED` | 不 | 设置里没有绑定转写或朗读 |
| `SPEECH_PROTOCOL_UNSUPPORTED` | 不 | 语音协议未知或不支持该角色 |
| `SPEECH_INPUT_TOO_LARGE` | 不 | 语音输入超过 25 MB |
| `SUBAGENT_IDLE_TIMEOUT` | 不 | 已撤回（D328）：空闲看门狗不再武装；代码仅为已存储结果保留 |
| `SUBAGENT_DURATION_TIMEOUT` | 不 | 已撤回（D328）：时长看门狗不再武装；代码仅为已存储结果保留 |

### 3. 3 工作空间/工具/权限

| 代码 | 可重审的 | 意义 |
|---|---|---|
| `WORKSPACE_REQUIRED` | 不 | 无工作空间限制 |
| `PATH_OUTSIDE_WORKSPACE` | 不 | 在显式外部路径权限决策之前路径逃逸沙箱，或提示词附件位于其会话 scratch/project/attachment 根目录之外 |
| `WORKSPACE_PATH_DENIED` | 不 | 显式的 `Read`/`Write`/`Edit` 路径命中了始终开启的安全拒绝名单（私钥、`.env` 文件、凭证包、`.git/objects`）；外部路径授权不会解除它（规格 15 §3） |
| `READ_PATH_IS_DIRECTORY` | 不 | `Read` 拿到的是目录；结果附带一条 `Glob` 建议 |
| `TOOL_BINARY_CONTENT` | 不 | `Read` 拒绝把二进制文件倾倒进模型上下文 |
| `TOOL_NOT_FOUND` | 不 | 未知工具 |
| `TOOL_DENIED` | 不 | 权限被拒绝/模式被禁止 |
| `TOOL_TIMEOUT` | 是的 | 工具执行超时 |
| `TOOL_FAILED` | 也许 | 工具已执行但失败 |
| `TOOL_ABORTED` | 不 | 工具在完成前被用户停止或回合中止取消 |
| `MUTATION_RETRY_BUDGET_EXHAUSTED` | 是 | 重复保护在同路径 `Edit` 或 shell patch 失败后终止本轮；携带 `details.kind`（`edit` 或 `patch-command`）、最后一个工具错误代码，以及按失败类别给出的 `details.recovery` 提示 |
| `PROCESS_RESOURCE_EXHAUSTED` | 是的 | shell 进程无法启动，因为操作系统暂时耗尽了进程资源 |
| `SHELL_NOT_FOUND` | 不 | 目录回退后没有有效的平台 shell 可用；消息承载指引 |
| `COMMAND_SHELL_CHANGED` | 不 | 固定的 shell ID 或方言在执行前已更改 |
| `COMMAND_SHELL_INVALID` | 不 | 设置提供了未知、不可用或错误的平台 shell ID |
| `PERMISSION_TIMEOUT` | 不 | 权限提示超时（映射为拒绝） |
| `PERMISSION_REQUIRED` | 不 | 等待用户决定 |
| `WRITE_DISABLED_IN_PLAN` | 不 | Write 的契约模式硬拒绝 |
| `EDIT_DISABLED_IN_PLAN` | 不 | 编辑的契约模式硬拒绝 |
| `PLUGIN_DISABLED_IN_PLAN` | 不 | 每个插件工具的契约模式硬拒绝 |
| `TOOL_DISABLED_IN_PLAN` | 不 | unknown/unlisted 工具的契约模式硬拒绝 |
| `PLAN_NOT_ACTIVE` | 不 | 在没有协商合同的情况下运行了提交工具 |
| `PLAN_KIND_MISMATCH` | 不 | Goal 模式下的 `SubmitPlan`，或 Plan 模式下的 `SubmitGoal` |
| `PLAN_APPROVAL_REQUIRED` | 不 | SubmitPlan/SubmitGoal 正在等待单独的批准 |
| `PLAN_APPROVAL_TIMEOUT` | 不 | 绝对 30 分钟计划批准期限已过 |
| `PLAN_APPROVAL_STALE` | 不 | 响应与实时 proposal/session/turn/tool-call/version 不匹配 |
| `PLAN_APPROVAL_INTERRUPTED` | 不 | 待批准在中止、崩溃或持久性失败期间关闭 |
| `PLAN_ARTIFACT_WRITE_FAILED` | 不 | 主机无法将确切的字节写入新的 `.pi/<kind>/*.md` 工件 |
| `PLAN_EXECUTION_INTERRUPTED` | 不 | 已批准的 queued/running Plan 或 Goal 执行已停止且不重播 |
| `PLAN_REQUIRES_INTERACTIVE_SESSION` | 不 | unattended/scheduled Plan 或 Goal 运行无法请求批准 |
| `PLAN_NOT_FOUND` | 不 | 没有审批记录与该提案 id 匹配 |
| `PLAN_SESSION_NOT_FOUND` | 不 | Plan/Goal RPC 点名了主机没有的会话 |
| `PLAN_WORKSPACE_REQUIRED` | 不 | 无法解析或创建会话的项目工作区或隔离 scratch 工作区 |
| `PLAN_ALREADY_ACTIVE` | 不 | 会话已经有一份正在协商的契约 |
| `PLAN_ALREADY_PENDING` | 不 | 同一回合的审批仍在等待时又收到了一次提交 |
| `PLAN_ALREADY_RESOLVED` | 不 | 第二次 approve/reject 到达了一个已经裁决的审批 |
| `PLAN_APPROVAL_CONFLICT` | 不 | 审批记录在版本守卫更新底下被改动 |
| `PLAN_INVALID_ACTION` | 不 | 审批响应既不是 `approve` 也不是 `reject` |
| `PLAN_INVALID_ARGUMENT` | 不 | submit/resolve 参数校验失败 |
| `PLAN_PERMISSION_MODE_REQUIRED` | 不 | approve 没有选择 `ask`、`accept-edits` 或 `auto` |
| `PLAN_PERMISSION_MODE_INVALID` | 不 | 选定的权限模式不是这三者之一 |
| `PLAN_MARKDOWN_TOO_LARGE` | 不 | 提交的 Markdown 超出工件大小上限 |
| `PLAN_REJECTED` | 不 | 用户拒绝了提案；本轮结束且不执行 |
| `PLAN_SUBMIT_FAILED` | 也许 | 主机无法记录提案 |
| `PLAN_CONFIGURATION_BLOCKED` | 不 | 提案或执行进行中时 `session.configure` 被拒绝 |
| `PLAN_ARTIFACT_INVALID` | 不 | 检查点工件在执行前未通过校验 |
| `PLAN_ARTIFACT_NOT_READY` | 不 | 工件尚未持久写入就被认领执行 |
| `PLAN_ARTIFACT_PATH_UNSAFE` | 不 | 工件路径逃逸了 `<workspaceRoot>/.pi/<kind>/` |
| `PLAN_ARTIFACT_COLLISION_LIMIT` | 不 | 主机用尽了唯一的工件名 |
| `PLAN_ARTIFACT_HASH_MISMATCH` | 不 | 执行时工件字节与记录的哈希不再一致 |
| `PLAN_EXECUTION_ACTIVE` | 不 | 该会话已有一个已批准的执行在运行 |
| `PLAN_EXECUTION_NOT_FOUND` | 不 | 没有排队中的执行与认领匹配 |
| `PLAN_EXECUTION_ALREADY_CLAIMED` | 不 | 另一个认领者抢先拿走了排队中的执行 |
| `PLAN_EXECUTION_STALE` | 不 | 执行 epoch 与当前会话不再匹配 |
| `PLAN_EXECUTION_STATUS_INVALID` | 不 | 当前状态不允许该状态迁移 |
| `PLAN_EXECUTION_CONFLICT` | 不 | 执行记录在版本守卫更新底下被改动 |
| `PLAN_EXECUTION_FAILED` | 也许 | 已批准的执行以错误结束 |
| `PLAN_INTERNAL` | 也许 | 没有更细分类的 Plan/Goal 主机失败 |
| `WRITE_DISABLED_IN_CHAT` | 不 | 历史遗留（D188 之前的 Chat profile）；为已存储的转录本保留注册，不再发出 |
| `BASH_DISABLED_IN_CHAT` | 不 | 历史遗留（D188 之前的 Chat profile）；为已存储的转录本保留注册，不再发出 |

`_IN_PLAN` 后缀和 `PLAN_` 前缀是历史性的：两种合约模式
（Plan 和 Goal）共享这些代码，而不是复制 `_IN_GOAL` 集
(**D198**)。渲染器从提案的 `kind` 中选择其措辞，因此
代码可以显示为“Plan”或“Goal”副本。

### 3. 4 Edit 契约（ADR 0087）

仅由 `Edit` 发出。版本与来源失败拥有各自的代码，因为每一个都指向不同的
下一步动作；把它们报告为 `TOOL_FAILED` 会丢失这一信息。见
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md) §11。

| 代码 | 可重试 | 含义 |
|---|---|---|
| `EDIT_TAG_REQUIRED` | 否 | `tag` 缺失或不是 4 位十六进制 |
| `EDIT_TAG_MISMATCH` | `Read` 之后可以 | tag 无法哈希出实时文件且漂移恢复拒绝；携带实时 tag 与锚点处的当前内容 |
| `EDIT_TAG_UNKNOWN` | `Read` 之后可以 | tag 格式正确，但本会话没有为该路径记录过对应内容 |
| `EDIT_LINES_UNSEEN` | 是 | 锚点引用了会话从未显示过的行；携带被揭示的内容 |
| `EDIT_CONTENT_MISMATCH` | 修正目标后可以 | PatchEdit 原文与请求范围不一致；重试前修正目标和 expectedText。不会发生任何写入。 |
| `EDIT_PARSE_FAILED` | 否 | 操作头格式错误、无冒号头下出现正文行、缺少正文，或出现 `-`/上下文行；主机消息在可能时指出所需语法 |
| `EDIT_RANGE_INVALID` | 否 | 范围反向、行号越界、操作重叠，或锚点重复 |
| `EDIT_BLOCK_UNRESOLVED` | 否 | `N*` 定位符无法解析；消息给出纯范围替代方案 |
| `EDIT_REGISTER_EMPTY` | 否 | 从未设置的寄存器粘贴 |
| `EDIT_REGISTER_AMBIGUOUS` | 否 | 存在多个待粘贴的匿名捕获时进行匿名粘贴 |
| `EDIT_REPAIR_AMBIGUOUS` | 否 | 边界修复候选在最小代价上并列 |
| `EDIT_NO_CHANGE` | 否 | 应用产生了与输入完全相同的文本 |
| `EDIT_AMPLIFICATION_LIMIT` | 否 | 下降展开超过膨胀上限 |

当消息报告 reveal 完整时，`EDIT_LINES_UNSEEN` **无需**再次 `Read` 即可重试：
被揭示的行已并入会话来源集，因此原样重试同一个 `tag` 即可应用。被截断的
reveal 不并入任何行，必须重新读取。

`EDIT_TAG_MISMATCH`、`EDIT_TAG_UNKNOWN` 与 `EDIT_LINES_UNSEEN` 在重复保护开始计数
之前，各自在每条路径上有一次免费尝试，因为每一个都已经携带了重试所需的东西。其余代码
在第一次出现时就计数，而耗尽额度的那次失败会以 §3.3 的
`MUTATION_RETRY_BUDGET_EXHAUSTED` 出现在 assistant 行上
（[18-line-anchored-edit-contract](/zh-CN/spec/03-runtime/18-line-anchored-edit-contract) §9.3）。
其 `details.recovery` 值区分语法修正与重新读取路径，避免后续操作在载荷本身格式错误时盲目重新读取文件。

### 3. 5 秘密/设置

| 代码 | 可重审的 | 意义 |
|---|---|---|
| `PROVIDER_SECRET_MISSING` | 不 | 启用的提供程序需要 API 密钥 |
| `MODEL_ALIAS_TOO_LONG` | 不 | 已配置模型别名超过 60 个 Unicode 字符 |
| `SECRET_STORE_UNAVAILABLE` | 也许 | 操作系统安全存储不可用（保留） |
| `SETTINGS_INVALID` | 不 | 设置有效负载无效（保留） |

### 3. 6 插件

| 代码 | 可重审的 | 意义 |
|---|---|---|
| `PLUGIN_NOT_FOUND` | 不 | 插件 ID 缺失 |
| `PLUGIN_INVALID` | 不 | manifest/package 无效 |
| `PLUGIN_LOAD_FAILED` | 也许 | enable/load 失败 |
| `PLUGIN_DISABLED` | 不 | 插件已禁用（保留） |
| `PLUGIN_PERMISSION_DENIED` | 不 | 插件缺少该调用所需的已声明且已授予的权限 |
| `PLUGIN_INTEGRITY` | 不 | 包校验和或签名与目录条目不匹配 |
| `PLUGIN_NETWORK` | 是的 | 市场下载或目录拉取失败 |
| `PLUGIN_HOST_TOO_OLD` | 不 | 包的 `engines.piDesktop` 范围排除了当前宿主 |
| `PLUGIN_MARKET_INVALID` | 不 | 市场目录格式错误或缺少必需的发布字段 |
| `PLUGIN_MARKET_UNTRUSTED_HOST` | 不 | 目录或包 URL 不在可信市场主机之内 |
| `PLUGIN_MARKET_YANKED` | 不 | 请求的发布版本已从目录中撤回 |
| `PLUGIN_MARKET_NOT_PUBLISHED` | 不 | 平台有该版本但尚未对外提供 |
| `PLUGIN_MARKET_ARCHIVED` | 不 | 插件已被平台下架 |
| `PLUGIN_MARKET_NOT_FOUND` | 不 | 平台没有该插件或该版本 |
| `PLUGIN_MARKET_RATE_LIMITED` | 是 | 下载接口要求客户端等待后重试 |
| `PLUGIN_MARKET_NO_SOURCE` | 也许 | 没有任何分发目标能提供该包 |
| `PLUGIN_CANCELLED` | 不 | 用户在下载过程中取消了安装 |
| `MCP_INVALID` | 不 | 用户的 MCP 服务器定义校验失败 |
| `SKILL_INVALID` | 不 | 用户的技能文档校验失败 |
| `SUBAGENT_INVALID` | 不 | 用户的子代理文档校验失败 |
| `CAPABILITY_INVALID` | 不 | Agent 能力根目录或作用域设置校验失败 |
| `PLUGIN_COMMAND_NOT_FOUND` | 不 | 命令 ID 丢失（保留） |
| `PLUGIN_CRASHED` | 是的 | 插件运行时崩溃（保留） |
| `PLUGIN_CONTRACT_MISMATCH` | 不 | 不支持的 manifest/api 版本（保留） |

### 3. 7 保留的详细代码（尚未发布）

记录了更细粒度的 provider/tool 区别，以供将来映射。
在发布之前，实现使用所示的规范父代码。

| 保留代码 | 今天的规范父母 | 笔记 |
|---|---|---|
| `PROVIDER_BASE_URL_INVALID` | `PROVIDER_ERROR` | 端点无效（400） |
| `PROVIDER_PROTOCOL_MISMATCH` | `PROVIDER_ERROR` | 错误的协议配置文件 |
| `PROVIDER_MODEL_NOT_FOUND` | `MODEL_NOT_CONFIGURED` | 未知模型 ID (404) |
| `PROVIDER_TIMEOUT` | `TIMEOUT` | network/server 超时（可重试） |
| `PROVIDER_UNSUPPORTED_CAPABILITY` | `PROVIDER_ERROR` | tools/vision 不支持 |
| `PROVIDER_DISABLED` | `MODEL_NOT_CONFIGURED` | 提供商已禁用 |

`WORKSPACE_PATH_DENIED` 和 `TOOL_BINARY_CONTENT` 在主机开始发出它们时已从
本表移出（§3.3）。

历史别名（切勿在新代码中使用）：`PROVIDER_AUTH_FAILED` →
`PROVIDER_UNAUTHORIZED`； `PROVIDER_STREAM_INTERRUPTED` → `STREAM_FAILED`；
`WORKSPACE_OUTSIDE_ROOT` → `PATH_OUTSIDE_WORKSPACE`； `SECRET_MISSING` →
`PROVIDER_SECRET_MISSING`； `SHELL_UNAVAILABLE` → `SHELL_NOT_FOUND`；
`SHELL_IDENTITY_STALE` → `COMMAND_SHELL_CHANGED`； `PLAN_APPROVAL_EXPIRED` →
`PLAN_APPROVAL_TIMEOUT`。截断不是错误：有界工具结果
带有一个标记，命名哪一端幸存以及其余部分在哪里，或者报告
同级结果字段中的有界窗口
（请参阅 [16-工具-结果-限制](/zh-CN/spec/03-runtime/16-tool-result-limits)）。

### 3.8 远程控制（RACP-WS / SSH 引导）

当会话位于经 `RACP-WS` 驱动的已配对远程主机上时，由桌面端的远程主机客户端与
`pi-host` 服务端发出（参见
[19-远程代理控制协议](/zh-CN/spec/03-runtime/19-remote-agent-control-protocol)、
[../05-security/02-remote-control-security](/zh-CN/spec/05-security/02-remote-control-security)、
ADR 0285）。渲染进程除了一个标识徽章外看不到本地/远程之分；这些码通过与其他调用
相同的错误对象浮现。

| 码 | 可重试 | 含义 |
|---|---|---|
| `HOST_DISCONNECTED` | 是 | 远程主机连接断开；进行中的调用被拒绝，客户端按游标重连并重新订阅 |
| `HOST_BOOTSTRAP_FAILED` | 否 | 经 SSH 配置远程 `pi-host` 失败（下载、校验和不匹配或 `install.sh`）；`details.reason` 指明阶段 |
| `HOST_VERSION_MISMATCH` | 否 | 远程 `pi-host` 版本与桌面不匹配；桌面拒绝驱动不兼容的主机 |
| `REMOTE_AUTH_FAILED` | 否 | 设备或配对令牌在 RACP-WS 升级时被拒 |
| `REMOTE_CONNECTION_FAILED` | 是 | RACP-WS 传输无法连接（非回环 URL、套接字被拒） |
| `REMOTE_FORWARD_FAILED` | 是 | 无法建立 SSH 回环端口转发 |
| `REMOTE_PATH_NOT_FOUND` | 否 | 远程项目/工作区路径在主机上不存在 |
| `REMOTE_PATH_FORBIDDEN` | 否 | 远程路径在主机允许的根之外 |
| `PAIRING_FAILED` | 否 | `connection/pair` 无法铸造设备凭据 |
| `PAIRING_TOKEN_EXPIRED` | 否 | 一次性配对令牌在配对完成前已过期 |
| `CAPABILITY_UNAVAILABLE` | 否 | 请求的操作对应主机声明为不可用的能力（如附件、工具中继） |

### 3.9 实时语音

实时语音错误通过应用所有的 IPC 和 Provider adapter 事件返回，不表示 Agent turn 失败。可重试错误表示瞬时条件清除后，用户可以重试同一通话；不会自动切换 Provider 或计费路径。

| 代码 | 可重试 | 含义 |
|---|---|---|
| `LIVE_DISABLED` | 否 | 设置中关闭了实时语音 |
| `LIVE_NOT_CONFIGURED` | 否 | 未选择有效的实时语音绑定 |
| `LIVE_PROVIDER_NOT_FOUND` | 否 | 所选 Provider 不存在、已停用或解析凭证期间发生变化 |
| `LIVE_AUTH_KIND_UNSUPPORTED` | 否 | 所选 Provider 凭证类型与 adapter 不兼容 |
| `LIVE_AUTH_REQUIRED` | 否 | 缺少所需 OAuth/API key，或凭证被拒绝 |
| `LIVE_ACCOUNT_ID_MISSING` | 否 | Codex OAuth 账号身份缺失或不一致 |
| `LIVE_ACCESS_DENIED` | 否 | Provider 拒绝访问或账号无权限 |
| `LIVE_RATE_LIMITED` | 是 | Provider 返回了速率限制响应 |
| `LIVE_PROTOCOL_UNSUPPORTED` | 否 | endpoint、模型或所选协议 profile 不受支持 |
| `LIVE_PROTOCOL_ERROR` | 否 | Provider 或 IPC 消息格式错误，或违反所选协议 |
| `LIVE_ALREADY_ACTIVE` | 否 | 另一通实时语音通话或麦克风释放隔离占用唯一通话槽位 |
| `LIVE_REQUEST_CONFLICT` | 否 | 相同幂等 request ID 被不同通话参数重复使用 |
| `LIVE_SETTINGS_IN_USE` | 否 | 准备期间设置发生变化，或活动绑定不可编辑 |
| `LIVE_MEDIA_RELEASE_UNCONFIRMED` | 否 | 未收到 Renderer 的媒体释放确认；Main 隔离麦克风租约 |
| `LIVE_STALE_CALL` | 否 | 通话、请求或采集 epoch 已不是当前值 |
| `LIVE_INVALID_OWNER` | 否 | IPC 或媒体端口 owner 与受信主 frame 不匹配 |
| `LIVE_MICROPHONE_BUSY` | 否 | Dictation、另一通 Live 通话或尚未确认的释放占用共享采集租约 |
| `LIVE_MICROPHONE_DENIED` | 否 | 用户或操作系统拒绝麦克风权限 |
| `LIVE_MICROPHONE_UNAVAILABLE` | 否 | 没有可用的麦克风设备 |
| `LIVE_MEDIA_UNSUPPORTED` | 否 | 浏览器媒体或 AudioWorklet 支持不可用 |
| `LIVE_PLAYBACK_BLOCKED` | 不确定 | 浏览器播放需要用户手势才能开始或恢复 |
| `LIVE_TIMEOUT` | 是 | 有时限的启动、握手、heartbeat、控制或清理阶段超时 |
| `LIVE_NETWORK_ERROR` | 是 | Provider 传输发生暂时性连接故障 |
| `LIVE_NETWORK_POLICY_UNSUPPORTED` | 否 | 桌面代理路由无法由 Live 传输安全表示 |
| `LIVE_AUDIO_BACKPRESSURE` | 否 | PCM 或播放 credit 的有界容量已耗尽 |
| `LIVE_EXECUTION_NOT_CONNECTED` | 否 | Provider 请求了当前不支持的函数/delegation 执行路径 |

## 4. 映射规则

### 主机 RPC 数字 → AppError.code
请参阅 `06-host-rpc-protocol.md` 数值表。
示例：主机 `1004` → `TOOL_DENIED`。

### 提供商例外
Node sidecar 将提供商 SDK 错误映射到：

- `PROVIDER_UNAUTHORIZED`
- `PROVIDER_RATE_LIMITED`
- `MODEL_NOT_CONFIGURED`（提供商拒绝选择的模型并返回 404）
- `PROVIDER_ERROR`
- `NETWORK_ERROR`
- `STREAM_FAILED`

精确的 `terminated` 提供商消息及等效的过早断流消息映射为 `STREAM_FAILED`。
请求准备阶段或响应后的 `PROVIDER_RATE_LIMITED` 使用共享运行时预算：首次尝试后最多连续重试二十次，
请求准备和流式失败一起计数。成功响应会在工具结果续行发起下一次提供商请求之前重置计数器。
非 429 瞬时故障——`STREAM_FAILED`、`NETWORK_ERROR`、`TIMEOUT` 和可重试的 `PROVIDER_ERROR`
（如上游网关 502/503/504）——共享另一个有界预算：首次尝试后最多连续重试二十次，
同样跨请求准备与流式阶段计数，并与 429 预算独立。两个预算都可中止。
429 路径在客户端退避前优先遵循 `retry-after-ms`、`retry-after` 秒值及 HTTP 日期标头，
等待上限为 30 秒；非 429 路径使用相同优先级，上限为 8 秒，否则依次等待 1、2、4 秒，
后续重试保持 8 秒。只重放失败的请求；会话及工具状态不变。
格式错误的 400/422 请求产生的不可重试 `PROVIDER_ERROR` 永不进入任何预算。

`NETWORK_ERROR` 以有界的 `details` 携带真正失败的传输层：
`networkCategory`（`dns`、`tls`、`timeout`、`refused`、`unreachable`、
`reset`、`proxy`，或在没有留下任何线索时为 `unknown`）、`networkCode`
（errno，例如 `ENOTFOUND`、`ECONNRESET`、`EPROTO`、`UND_ERR_SOCKET`），
以及传输层提供时的 `networkSyscall` 和 `networkHost`。只保留裸主机名——
绝不包含 URL、端口、路径、查询串或凭据——当 `providerCode` 会重复
`networkCode` 时省略它。刻意不引入按层划分的错误码（`DNS_ERROR`、
`TLS_ERROR`、`SOCKET_RESET` 等）：分类字段已能区分这些层，而无需为每一层
增加用户可见的错误码与本地化文案。

诊断来自 fetch 边界处的实时 cause 链，而不只是提供程序消息：pi-ai 会把被
拒绝的请求摊平成 `errorMessage`，等到分类运行时 undici 存放在 `error.cause`
里的 errno 已经消失，裸 `fetch failed` 只能被记为 `networkCategory: unknown`；
而 fetch 包装层仍持有原始 Error，并从它给出同一组经过校验的字段。捕获到的
cause 同时确定了阶段：没有任何响应到达时故障记为 `phase: request`，这正是它
与「响应中途断流」的区别。`networkRoute`（`direct`、`environment-proxy`、
`http-proxy`、`socks5-proxy`）指出请求实际走的链路，代理这一跳失败无需再从
errno 猜测。

同一来源在一轮内连续两次这样失败（完全没有响应）时，下一次尝试前会重建提供
程序传输，而不是继续复用同一个 undici 连接池。重建是进程级的、且有明确边界：
每个连续失败序列只重建一次，每 30 秒最多一次，且 `dns` 永不触发重建（新连接池
无法改变名字解析结果）。替换在关闭旧 dispatcher 之前安装，旧的 dispatcher 采
用优雅关闭，因此其他会话已派发的请求仍会在它原本使用的连接池上完成。生效的
链路会被原样复现，绝不会悄悄降级为直连。

### 权限超时
UI/host 超时在内部发出 `PERMISSION_TIMEOUT`，工具结果向代理显示为拒绝 (`TOOL_DENIED`)。

### Shell 和 Plan/Goal 检查点失败

仅当目录回退发现不可用时才返回 `SHELL_NOT_FOUND`
平台外壳。 `COMMAND_SHELL_CHANGED` 永远不会使用不同的 shell 重试；
该回合必须获得新的有效 ID/dialect。 `PLAN_ARTIFACT_WRITE_FAILED`
从不创建批准行。 `PLAN_APPROVAL_TIMEOUT` 仅适用于
绝对待决期限；
`PLAN_EXECUTION_INTERRUPTED` 标识已批准的 queued/running
执行因中止或主机恢复而中断。 `PLAN_KIND_MISMATCH` 是
终止工具错误，如 `PLAN_NOT_ACTIVE`：提交工具运行于
错误的合同，因此没有编写任何工件，也没有创建批准行。

## 5. UI 处理指南

| 类 | 用户界面行为 |
|---|---|
| auth/config（`PROVIDER_SECRET_MISSING`、`MODEL_NOT_CONFIGURED`） | 带有设置 CTA 的助理错误消息 |
| 拒绝许可 | 内联工具卡状态 |
| 可重试的 provider/network | 带诊断详情的助理错误消息，不提供重放动作；失败回合保留已完成的工作，由用户自己的下一条消息继续；会话级的失败回合恢复卡仅在没有结构化助理错误时作为信息性后备 |
| internal/host 不可用 | 降级横幅 + 恢复提示 |

消息绑定提供程序故障从不使用 toast 或浮动全局横幅。
助手错误消息显示本地化摘要和稳定代码，并带有
包含经过编辑的提供商响应的可访问详细信息披露，
提供商 ID 和模型 ID。提供商详细信息上限为 600 个字符，并且
公共 credential/header 值在事件发射或持久化之前进行编辑。
详细信息披露也可能显示有界的 `phase`、`providerStatus`、`providerCode`、
`providerWaitMs`、`streamMs`、`retryAttempt`、`networkCategory`、
`networkCode`、`networkSyscall`、`networkHost`、`networkRoute`、`requestMessages`、
`requestBytes` 和 `compactionGeneration` 字段。请求字段只有计数与字节大小，
压缩字段是检查点世代计数器，均不携带消息内容。当瞬时提供商故障正在重试时，
活动指示器的原因气泡会显示本地化摘要、稳定错误码，并在网络故障时显示传输层
errno（`NETWORK_ERROR · ENOTFOUND`），因此失败层级在重试期间与日志记录中
同样可见。

助理错误卡与底部错误提示共享恢复资格，两者都不提供请求重放。现有的“打开设置”
按钮把网络配置故障路由到通用（管理代理设置），把 provider/模型/鉴权/计费故障
路由到 Agent。终止性的未知/内部错误也不会获得额外的恢复动作。布局、按钮样式和
标签保持不变。

失败回合由用户自己的下一条消息继续。两个界面都不重新提交上一条提示：那次重放会
经修订/编辑路径从最后一条用户消息处截断转录，当失败回合是唯一的回合时会把整个
会话清空。已完成的工具结果和文件修改仍留在转录中，会话级的失败回合结果卡保持信息
性，并在存在结构化行内助理错误时让位。

## 6. i18n 按键约定

```text
errors.<code>
errors.<code>.action
```

示例：

- `errors.PROVIDER_SECRET_MISSING`
- `errors.PROVIDER_SECRET_MISSING.action`
- `errors.HOST_UNAVAILABLE`

## 7. 验收

1. 每次 IPC 失败都会返回 `AppError.code`
2. 主路径上没有原始非类型化字符串故障
3. Plan/Goal 硬否认使用显式特定于工具的代码； Bash 从未被否认
   仅仅因为运营模式而采用任一合同模式，而不是
   遵循权限策略
4. 主机数字代码映射到稳定的字符串代码
5. 无效的 shell 设置、no-effective-shell/stale-pin、artifact-write、
   到期、计划拒绝和重新启动中断路径映射到稳定
   代码；仅允许记录的预转目录后备，并且不进行任何工作
   正在重播
