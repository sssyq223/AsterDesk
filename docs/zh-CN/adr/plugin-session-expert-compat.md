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

## 影响

旧插件继续兼容；迟订阅者先订阅再查询。远程和 SideAsk 会话不参与跟随。
取消仍优先硬终止，AbortSignal 尽力送达。验证覆盖真实子进程、面板归属、
过期授权与文件边界。
