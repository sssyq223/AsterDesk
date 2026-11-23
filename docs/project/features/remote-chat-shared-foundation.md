# 手机共享聊天基础：第一阶段

## 基线与范围

- 工作树：`D:\AsterDesk-worktrees\remote-chat-shared`
- 分支：`feat/remote-chat-shared`
- 基线：记忆分支 `a0699ff15`，快进合并 `feat/git-repo-ui` 至 `5210bb7e2`。
- 不复用旧手机分支，不修改原记忆工作树或主分支。
- 本阶段共享**展示和回答规则**，不是完整的 React UI 组件迁移，也不是 Bot 任务系统。

## 已实现

1. `packages/shared/src/chat-presentation.ts`：桌面与手机共用完成报告显示、协作队列分类和提问答案收集规则。
   - 只根据 Host 提供的 `sessionMessage` 判断协作身份，不根据正文或 JSON 猜身份。
   - 完成报告必须匹配来源会话、任务回复关系与合法终态；未知格式原样显示。
   - 不改写持久消息或模型输入，不赋予来源任何授权。
2. RACP `RacpTurn` 新增可选 `sessionMessageId`，Host 同时投影运行中与排队交付，兼容原客户端。
3. 手机历史与实时消息保留来源，完成报告显示可读正文；来源置于时间前，可跳转来源会话，删除或不可访问时提示。
4. 手机队列只为人工输入提供重排/取消控件，协作回调不进入人工队列。
5. 手机提问卡支持选项之外的自定义回答；多选保留选项并追加自定义内容，单选保持互斥。
6. 服务器发起的审批/提问响应走 `sendSocket`，使用已有 LAN/Relay 传输封装，不绕过 Relay 加密。
7. 断线后清除旧连接请求 ID，重连时恢复当前会话、待确认事项和历史结果。先应用快照再按游标订阅，避免提前到达的增量被快照覆盖；选择序号防止旧会话请求覆盖新会话。

## 分层与以后封装 App

- `remote-web` 保持独立包，只依赖共享规则和远程协议，不导入 Electron 或桌面组件。
- Host 是执行、消息和审批事实来源，手机关闭不应成为任务生命周期结束条件。
- 后续逐步把网页中的连接、导航状态和展示拆分，再抽共享 UI 组件；当前生成网页脚本仍在一个文件中，不声称已完成整体解耦。
- PWA 或 Capacitor 壳可以复用网页。扫码、凭据安全存储、文件、系统推送应通过适配层接入。
- 套壳不会自动获得可靠锁屏推送；也不代表 Agent 可脱离工作设备运行。

## 验证

- Shared 源码测试、AgentHost 测试、remote-web 测试、桌面消息/队列/AskTool/LAN 服务测试。
- Shared、AgentHost、remote-web 与桌面依赖构建；桌面 TypeScript 检查。
- `mobile-collaboration.test.ts` 执行生成网页的实际函数：LAN/Relay 的共享规则、历史/实时来源、去重、队列、来源跳转、自定义回答、确认失败保留、快照与订阅竞争、快速切换及自动重连。
- 浏览器隔离场景：真实 HTTP/WebSocket + AgentHost 桥接，模拟执行器，不读取用户会话、不调用真实模型。
- 390×844 Chromium 手机模拟验证：完成报告、来源跳转、刷新恢复审批、审批后继续、断线恢复提问、自定义多选答案、提交后继续、结果重连恢复且无重复。无页面脚本/控制台错误。

### 复跑浏览器闭环

可选依赖 Playwright 不加入产品依赖。在临时目录安装后，设置：

```powershell
$env:ASTERDESK_PLAYWRIGHT_MODULE = '<临时目录>\node_modules\playwright'
$env:ASTERDESK_BROWSER_EXECUTABLE = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$env:PI_SCRATCH_DIR = '<测试产物目录>'
node apps/desktop/test/fixtures/lan-remote-collaboration-browser-check.cjs
```

先构建 workspace 依赖。脚本自动启动和关闭隔离测试服务，将截图和 JSON 结果存到指定临时目录。无浏览器路径时使用 Playwright 自带 Chromium（需自行安装）。

## 未覆盖／下一步

- 实体 Android/iOS 手机、真实公网 Relay 加密端到端、真实模型委派/评审闭环、长期运行与休眠恢复。
- 重连会恢复待答问题，但未提交的提问卡选项/自定义输入目前不持久保存；聊天输入草稿与提问卡草稿是不同对象。
- 手机完整 UI 组件共享、主题统一、移动键盘/安全区域适配和 App 封装。
- Bot 持久任务、异常重试策略、调度和系统推送。
- 尚未据此声称无人值守任务系统通过验收。


## 第二阶段：共享展示组件（进行中）

- `packages/shared/src/chat-ui.ts` 提供无框架的展示树和共享 CSS；不含 React、Electron、业务状态或授权逻辑。
- 桌面 React 适配器与手机 DOM 适配器使用同一份选项内容、用时／步骤摘要和工具标题组件。共享样式由两端各加载一次；桌面审批仍保留现有 Button 和原回调，手机按钮使用展示树。
- 手机提问选项改为纵向列表与绿色选择圆点，确认卡和按钮接入共同视觉规范；工具组不再重复显示整轮步骤数。
- 桌面原来的翻译、计时状态、展开动画、输入法保护与权限判断保留。
- Shared 全部源码测试、手机测试、桌面提问／审批样式测试、执行区逻辑及真实 React SSR 测试、类型检查通过。浏览器隔离闭环再次通过。
- 尚未共享：完整提问卡状态机、运行中计时布局、工具详情渲染、消息 Markdown 组件与完整主题同步。
- 此轮没有真实模型调用，不会在左侧产生用户可见的模型测试会话。发布后的真机验收和真实模型协作闭环仍必须补做。

## Current extraction status (2026-11-20)

The earlier phase notes above describe historical milestones. The current React
transcript shares message frames, process/tool disclosures, decision cards and
tool labels/icons through `@asterdesk/chat-ui`. This increment also moves prose,
reading rhythm and user-bubble geometry into that package, and replaces the
remote regex Markdown parser with the same React Markdown/GFM base renderer used
by desktop. Mobile chrome no longer overrides those components with legacy row
styles. Desktop-only wallpaper and rendering capabilities remain in its adapter.

Remaining host differences are explicit: mobile protocol grouping and scroll
restoration, desktop streaming blocks/math/highlighting/previews, and mobile
touch/navigation/attachment adapters. This is not a claim that every desktop
feature or the complete mobile page has been unified.
