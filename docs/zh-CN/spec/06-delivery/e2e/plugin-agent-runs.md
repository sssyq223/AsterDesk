# E2E-PLUGIN-agent-runs：显式独立运行

> 对照：[英文源规格](/spec/06-delivery/e2e/plugin-agent-runs)。

## 环境与主路径

使用临时插件、隔离 Host 数据库/工作区和本机 loopback HTTP/SSE 模型，不接入真实
用户 profile、运行中的桌面或付费模型。该接口仅插件进程可用，不需要 `verify:ui:*`。
完整场景和测试映射见[英文场景](../../../../spec/06-delivery/e2e/plugin-agent-runs.md)。

1. 临时插件分别声明并明确批准 `agent.run`、`agent.run.project`、
   `agent.run.project.write`。从真实插件工具入口调用，不允许读取当前聊天。
2. 后台启动，显式 assistant/user 消息、`acceptEdits`、Read/Edit 工具和临时目录。
3. 本机模型依次请求 Read、使用返回行号凭据 Edit、读取/确认新内容并结束；
   验证实际文件、assistant/tool 顺序、文本、次数和累计 usage。
4. 验证带 owner/runId 的事件和状态；在派发边界暂停、send、取得 accepted ID、恢复。
   下一次模型输入只包含一次追加消息；终态未派发列表不含已消费消息。
5. 工具阻塞时停止，保持 stopping，等待原生 worker/子进程实际结束再归还执行名额。
   已排队运行直接停止，不创建子进程；迟到事件不能复活。

## 安全与生命周期

覆盖独立授权、默认只读、面板拒绝、跨实例 ID、工作区切换、撤权、禁用/卸载、
Host 替换、begin/auth/tool 期间取消、EOF、子进程崩溃、期限和并发上限。
拒绝未知工具/字段、shell、聊天继承、附件、MCP、委派、超限帧及输出。
拒绝越界、穿越、链接、保护根目录和嵌套敏感内容；不同运行不能共享 Edit 凭据。
验证精确 provider/model/thinking，不得降级默认模型；认证按请求刷新，密钥和原始异常不外泄。
零 usage 有效；缺失 usage 必须 incomplete。

## 测试映射

- `apps/desktop/test/plugin-run-native-flow.test.mjs`：真实插件 SDK→Main→打包侧车→
  隔离原生 Host 的完整进程链，以 loopback 模型驱动 Read/Edit/Read/最终结果。
  先构建并固化当前 Host、核对 SHA256，再把 `ASTERDESK_PROFILE_TEST_HOST` 设为该可执行文件，
  运行 `node --test apps/desktop/test/plugin-run-native-flow.test.mjs`。缺少 Host 设置会跳过，不能算通过。
- `plugin-runs.test.mjs`：真实插件进程/SDK、Main 队列、权限、状态与控制。
- `plugin-run-service.test.mjs`：真实 Main 服务，以 Host/模型选择/transport 为外部边界。
- `plugin-run-transport.test.mjs`：真实原生子进程、NDJSON、环境和退出。
- runtime `plugin-run*.test.ts`：tsc 编译与打包后的 Node 侧车均通过真实 pi adapter 使用 loopback 模型。
- Rust `plugin_agent`：真实临时原生 Read/Edit/Read、权限、路径、租约和隔离。

这些测试分别验证不同边界，不得把单层通过描述为完整 Desktop 全栈 E2E。
交付必须逐项记录实际命令和结果，未运行与失败项明确保留。
