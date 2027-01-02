# 插件独立 Agent 运行

> 对照：[英文源规格](/spec/07-plugins/plugin-agent-runs)。

`pi.agent.run` 是可选的插件进程接口，和无工具的一次性 `agent.complete` 分开。
每次运行启动独立 Node 侧车，仅使用显式传入、保留顺序的 user/assistant 消息和可选 system。
不会继承当前聊天、Plan/Goal、专家、扩展、记忆、技能或上下文策略。
现有补全和聊天执行路径不变。

## 首批边界

支持多轮模型执行、显式原生文件工具、后台状态、事件及停止/暂停/恢复/追加消息。
持久会话、临时聊天保存、附件、插件/MCP 工具和委派留待后续；未知字段直接拒绝。
公开类型见 `packages/plugin-sdk/src/plugin-run.ts`；完整约束见
[英文规格](../../../spec/07-plugins/plugin-agent-runs.md)。

三个权限均为独立高风险授权：

| 权限 | 能力 |
| --- | --- |
| `agent.run` | 用显式上下文消耗模型额度 |
| `agent.run.project` | 在捕获的本地工作区内读取和搜索 |
| `agent.run.project.write` | 在该范围内 Write/Edit |

工具默认空，仅接受 `Read`、`Glob`、`Grep`、`Write`、`Edit`。
`permissionMode: "readOnly"` 或 `scope.readOnly: true` 拒绝写工具；
`acceptEdits` 不能代替写授权。旧 `agent.complete`、文件、会话授权和目录句柄均不隐含新权限。
`scope.paths` 若提供，只能包含工作区内一个已存在目录，用于缩小根目录。
不得借路径穿越、链接、敏感目录或应用数据目录扩大访问范围。

Main 绑定加载实例、工作区、激活版本与模型；Rust 以仅内存的不透明租约管理文件权限、
期限和每次运行独立的行号编辑凭据，执行前重新检查启用与授权状态。
不伪造普通聊天会话，也不开放通用 Host RPC。工作区切换、撤权、超时、卸载或崩溃会取消工作。
进程隔离不是可信宿主代码的操作系统沙箱。

## 输入、状态和控制

必填 `modelKey: "providerId/modelId"` 和 1–512 条非空 user/assistant 消息。
消息总长不超过 200,000 字符；system 不超过 32,768 字符。
`maxTurns` 为 1–32，默认 8；`timeoutMs` 为 1–300,000，默认 120,000，包含排队和暂停。
`maxTokens` 为正安全整数，限制累计已报告用量；未知 usage 标记 `incomplete`。
显式零用量有效。模型或 thinking 不支持时拒绝，不换模型或静默降级。

默认等待终态结果；`background: true` 返回状态。
状态依次涉及 `queued`、`running`、`paused`、`stopping`、`finished`；终态带结果。
按加载实例隔离 ID，其他实例返回 `NOT_FOUND`，卸载删除；不持久保存。
每实例最多保留 32 份终态快照。

`onEvent` 接收带 runId 的 `state`、`text`、`turn`、`tool` 事件，回调异常不打断运行。
`pause` 是协作暂停：已发出的模型/工具可以收尾，下一次模型/工具派发等待恢复；不会回滚已执行写入。
`stop` 撤销权限并中止，资源清理完成前保留 `stopping` 和执行名额，迟到事件不能复活运行。
`send` 仅追加 user 消息，返回顺序一致的 `acceptedMessageIds`；接收不等于已发给模型。
每次运行最多接收 32 条追加消息，累计序列化 UTF-8 批次不超过 64 KiB（含宿主生成 ID）。终态尽可能通过 `undeliveredMessageIds` 和 `pendingMessageCount` 报告未派发消息。

每插件滚动一分钟最多 8 次启动；每实例最多 8 个未结束、2 个活动执行；
全局最多 32 个未结束、8 个活动执行。排队暂停不占执行名额，已开始的暂停仍占名额和原期限。

## 验收

仅使用临时插件/工作区和离线模型边界，覆盖真实插件进程调用、事件和控制、
模型→Read→行号 Edit→模型→最终结果，以及越权、链接、撤权、超时、停止、崩溃、卸载。
不访问用户真实资料、付费模型或运行中的桌面实例。
