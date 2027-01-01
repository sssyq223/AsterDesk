# 插件系统

> **翻译说明：** 本页是与 [英文源规格](/spec/07-plugins/README) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


> 目录：`docs/spec/07-plugins`

插件作者应从面向任务的
[从零到一开发指南](/plugin-development) 开始阅读。本目录中的文档
定义规范性契约与实现边界。

| 文件 | 描述 |
|---|---|
| [01-plugin-system.md](/zh-CN/spec/07-plugins/01-plugin-system) | 插件系统概述 |
| [02-plugin-manifest-schema.md](/zh-CN/spec/07-plugins/02-plugin-manifest-schema) | Manifest Schema |
| [03-plugin-api.md](/zh-CN/spec/07-plugins/03-plugin-api) | 插件 API |
| [04-plugin-security.md](/zh-CN/spec/07-plugins/04-plugin-security) | 插件安全 |
| [05-plugin-lifecycle.md](/zh-CN/spec/07-plugins/05-plugin-lifecycle) | 生命周期 |
| [06-plugin-packaging.md](/zh-CN/spec/07-plugins/06-plugin-packaging) | 包装及安装 |
| [07-plugin-marketplace.md](/zh-CN/spec/07-plugins/07-plugin-marketplace) | 插件市场 |
| [08-plugin-signing-updates.md](/zh-CN/spec/07-plugins/08-plugin-signing-updates) | 签名和更新 |
| [09-plugin-command-palette.md](/zh-CN/spec/07-plugins/09-plugin-command-palette) | 命令面板 |
| [10-plugin-devex.md](/zh-CN/spec/07-plugins/10-plugin-devex) | 开发者经验 |
| [11-plugin-storage-isolation.md](/zh-CN/spec/07-plugins/11-plugin-storage-isolation) | 存储隔离 |
| [12-plugin-ipc-and-host-services.md](/zh-CN/spec/07-plugins/12-plugin-ipc-and-host-services) | 主机服务和 IPC |
| [13-plugin-permissions-matrix.md](/zh-CN/spec/07-plugins/13-plugin-permissions-matrix) | 权限矩阵 |
| [14-plugin-roadmap.md](/zh-CN/spec/07-plugins/14-plugin-roadmap) | 插件路线图 |
| [15-plugin-center.md](/zh-CN/spec/07-plugins/15-plugin-center) | 插件中心（发布侧） |
| [16-trusted-extensions.md](/zh-CN/spec/07-plugins/16-trusted-extensions) | 受信任扩展（sidecar 内扩展面） |
| [17-computer-use-capture.md](/zh-CN/spec/07-plugins/17-computer-use-capture) | Computer Use 窗口捕获与坐标验证 |
| [18-slipwing-native.md](/zh-CN/spec/07-plugins/18-slipwing-native) | 原版 Slipwing CLI 桥接与一次性批准 |
| [20-context-strategies.md](20-context-strategies.md) | 保留原生压缩的可选受信任插件历史投影 |
| [plugin-project-roots.md](plugin-project-roots.md) | 进程专用且归加载实例所有的项目目录授权 |
| [plugin-editing-surfaces.md](plugin-editing-surfaces.md) | 编辑器布局、保状态脱离、局部截图、主题合成预览与限时试用 |
