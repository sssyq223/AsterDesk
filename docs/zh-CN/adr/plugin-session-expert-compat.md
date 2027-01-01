# ADR：插件会话跟随与专家 SDK 兼容

> 翻译说明：本文对应英文 [plugin-session-expert-compat](/adr/plugin-session-expert-compat)，以英文版本为准。

- 状态：已接受
- 日期：2026-12-31

## 背景

上游插件依赖当前会话快照、跟随事件和专家辅助类型。本地已有会话选择、
专家进程隔离及 Rust 权威授权，不能照搬无权限广播。

## 决策

getActive 增加 projectPath 和 activeTurn，保留 modelKey；session:activated
跟随本地选择与轮次变化，清空发送 null。路径来自 Host，轮次复用现有生命周期。
重复快照去重与旧读取失效分开处理。保留 session.read.all 和项目范围；
视图还须具备视图、产物权限并核对主框架和归属。独立面板只能查询快照，不能读取产物。

专家新增 defineExpert、兼容类型、直接上下文字段和 state.list，保留 binding、
自动状态与现有隔离。工作区读取只接受已授权声明路径，禁止访问桌面数据目录、
链接、越界路径和超限文件，读取后再次核验授权。不增加新运行时或数据库迁移，
不开放 renderer.extension，不迁移上下文策略或 OAuth。

## 已接受的扩展：逻辑文件与工具结果（2027-01-01）

通过既有专家状态通道和 Rust 持有的 `session_expert_files` 表开放 `ctx.state.readFile`、`writeFile` 与 `deleteFile`。复用精确的会话、插件、专家及版本授权、名称校验、配额、KV 操作队列和明确的 Host 确认；`flush` 包含已排队的文件变更。文件与 KV、工作区路径保持独立。缺失文件返回 `undefined`，缺失 KV 键仍返回 `null`，空文件保持存在。这是增量 SDK 扩展，不迁移数据库，也不改变存储归属。

私有 JavaScript 处理函数可返回 `unknown` 或 `Promise<unknown>`，在专家进程内归一化：保留字符串，从对象的 `content` 数组提取文本块，经 `String(text ?? '')` 转换、过滤空字符串后以换行拼接；无非空文本时回退为 `JSON.stringify(value ?? null, null, 2)`。顶层函数、symbol 和序列化失败会拒绝调用，错误与取消语义保留。选择适配而不扩大运行时协议，既有 `{ text }` 结果与 1 MiB UTF-8 输出预算不变。原有字符串处理函数和持久化状态保持兼容，不开放工作区写入或结构化结果传输。

## 影响

旧插件继续兼容；迟订阅者先订阅再查询。远程和 SideAsk 会话不参与跟随。
取消仍优先硬终止，AbortSignal 尽力送达。验证覆盖真实子进程、面板归属、
过期授权与文件边界。
