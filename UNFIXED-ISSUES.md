# AsterDesk 未修复问题清单

> 生成时间：2026-10-22
> 分支：`feat/git-repo-ui`
> 基线提交：`97afa1f4c`（fix(chat): trail the reconnect row after the work it describes）
> 本文档只记录**当前仍未修复**的问题；末尾附已验证修复项，便于区分。

---

## 本轮记录：浏览器页面留在面板之上（串会话 / 串子智能体面板）—— 已修复，已合入 main 并经用户实测通过

- 分支：`fix/browser-guest-surface-leak`（自 main `f71551c20` 迁出）；合入 main `f01c88107`（`--ff-only` 快进，三个提交）。
- 修复提交：`2260026c9`（表面下屏）、`397a56d3e`（本文档记录）、`f01c88107`（后台标签图标）。
- 现象：右侧工作面板的浏览器已不在前台（切到子智能体面板，或切到另一个会话的标签），SillyTavern 页面仍画在最上层，而且位置仍是旧矩形（右侧与下方留白）。用标签上的 × 关闭才能让它消失。
- 根因一：工作面板隐藏插件视图时**不销毁**它（返回的标签要保留页面），隐藏走 `pluginViews.setVisible(false)`；但这条调用被 `plugin-ui-ipc` 的所有权守卫 `!ownsChromeSession(...)` 提前 `return` 吞掉。`BrowserHost.disposeTab()` 会把 `chromeTabId` 清成 `null` 却保留 `chromeSessionId`，此后任何 `（会话, 标签)` 都匹配不上，表面**永远**不会 detach → `chrome` 不清 → 客人继续可见。
- 根因二：`hole`（网页在插件视图内的矩形）在该表面离开或换成别的插件时不清空；同一插件视图重新挂上时会先按旧矩形把页面画一次。
- 修复：① 没有任何会话/标签仍占着 chrome 时，隐藏必须照常 detach（新增 `hasChromeOwner()`）；② 丢了标签 id 的 chrome 仍归其会话所有，该会话自己的隐藏仍能把它撤下；③ 表面离开或换插件时清 `hole`。
- 验证：新增 `apps/desktop/test/browser-guest-surface.test.mjs`（5 条）；三处反向验证各自能让对应测试变红；桌面定向 271 通过；全量 4305 条中 11 条失败与 main 基线的 12 条为同一批既存失败（main 多出的 `subagent prose fills its resized dock` 为偶发），**零新增失败**；`typecheck`、`docs:check`、`architecture`、`policy-sync` 均通过。
- 未采用：`BrowserHost.setGuestVisible` 再加一层表面校验——`guestBounds()` 已要求 `chrome.visible` 且 `holePluginId` 与插件匹配，该层冗余，反向验证无法失败，按死代码规则未加入。

## 本轮记录（2026-11-28）：Stop 后回合不结算——已修复并合入 main

- 合入：main `94f4fa1f3`（`fix(runtime): merge the stopped-turn settlement and delegate card fix`），来源分支 `fix/turn-settles-before-next-prompt`（`fa6af365e`）已推送；该分支、对应工作树与远端分支均已删除。
- 语义变更：**Stop 现在会连带中止本回合的子智能体**，原 D352「父停子继续」作废；紫色等待（D328）保持不变。
- 父级根因：`turn_end` / `agent_end` 是**一次性**事件。为维持紫色等待，`keepTurnOpenForDelegates()` 会 `break` 把它们丢掉，而 Stop 让等待条件瞬间消失后没有人补发，界面永远收不到回合结束，所以计时不停、下一轮也继承不到干净状态。现由 `settleHeldRunEnd()` 在 Stop 时补发 `turn_end` / 结算状态 / `agent_end`。
- 连带删除：整套唤醒回合机制（`wakeParentForUnclaimedReport`、`beginWakeTurn` 等）与 sidecar 白名单里的 `session.beginTurn` / `session.endTurn`——没有幸存者后无人调用它们。
- 子智能体卡片根因：卡片秒数依赖 store 的 `runningDelegationIds`（旧的「幸存者」名单），该名单要等派发结算事件才清空，于是卡片在已停止后又多走了几秒。现改为只由回合自身的存活状态结算。
- 验证：agent-runtime 1076 通过 / 1 跳过；host-runtime 112 通过；桌面定向 54 通过；`typecheck`、`docs:check`、`architecture`、`policy-sync` 均通过；两处反向验证（恢复幸存者名单、关掉结算分支）都能让测试变红。
- 用户实测（包 `test-turn-settles-9a89422e2`）：会话 `80665ddd-ec04-4db9-90b4-cf0814a7d34d` 回合 `db9be464-2208-4467-9fb0-d4225689fd59` 在 11.78s 中止，`sleep 30s` 未跑完，子智能体面板显示「已停止 · 9 秒」。卡片秒数修复（包 `test-turn-settles-357d99d8f`）经用户确认后合入，未单独留桌面复测记录。

### 遗留（仍未修复）

1. **`runningDelegationIds` 已无桌面端使用者** —— 它仍保留在运行时状态和 RPC 契约中，并有测试覆盖。本轮只移除了桌面端的消费，没有删除字段本身；删除它属于协议改动，需要连带处理运行时、host 与相应测试。

## 暂缓处理记录（2026-10-27）

> 用户决定：先记录，不修改产品代码；等用户准备好干净工作区基线、再次授权后处理。
> 本次记录前工作区干净，HEAD 为已推送的 `56c9cce10`。本节仅更新文档，不代表已打包或已验收。
> 下方旧章节保留原始日期和当时状态，不应把其中旧的“未提交”描述当作当前工作区状态。

### A. 消息提示被右工作区原生网页遮挡——未修复，层级原因已确认

- 现象：多行 Toast 的下半部分进入右侧网页区域后被遮挡，用户希望提示能置于最上层。
- 证据：`Toast.tsx` 在普通 DOM 中渲染；`chrome.css` 已给 Toast 设置 z-index 1200，但 Electron 原生 WebContentsView 仍在 renderer DOM 上方。`blocking-overlay.ts` 与 WorkPanel 已为阻塞对话框隐藏原生视图，Toast 未接入。
- 讨论过的方向：真正跨原生网页置顶需要独立原生提示浮层等方案，处理透明区域点击穿透、窗口移动/缩放、焦点、生命周期与多条通知；尚未选定或实现。不应只增大 z-index，也不应默认每次通知都隐藏网页造成闪烁。
- 后续验证：网页、普通文件预览、窄窗口、多行与堆叠通知，关闭按钮可点击且不抢输入焦点；不影响右工作区交互。

### B. 首次发送等待连接期间用时归零——未修复，存在可复现投影路径，实际触发待确认

- 用户澄清：不是固定 20 秒，也不是后续重连时总用时反复归零；快速连接时计时连续，首次连接长时间未成功时会出现归零，视觉上类似重新发起连接。
- 正确预期：同一次发送应连续计时，不应因首次连接/状态交接而归零。用户明确要求先不修。
- 代码线索：`projectRuntimeTurnTimings` 在 pending 临时身份切换正式运行身份时优先采用后端 `turnStartedAt`，可能替换较早的发送起点；同一正式 turn ID 的后续投影保留起点。运行时的整轮 `turnStartedAt` 与单次请求 `requestStartedAt` 不同，不能把网络重试等同新用户消息。
- 临时函数探针曾输出 7→0、23→0、41→0，同轮后续投影不归零；仅证明该输入序列能复现，不证明用户实际发生了重连或新建运行轮次。尚未取得实际事件轨迹。
- 下一步：捕获首次发送至连接成功的 request ID、turn ID、两个起点和阶段事件，区分身份交接、首次准备延迟与实际重试；保留真正新发送/显式重试的独立计时语义。

### C. 用户消息发送后，“用时＋AI 回复”出现时整体约上移 1px——未修改，待实测

- 用户观察到约 1px 上移；未完成逐帧测量，不能当作已确认根因。
- 线索：`useTranscriptScroll.ts` 的提交锚点使用 getBoundingClientRect 小数坐标，`submittedTurnPlacement` 混用整数 scrollHeight/clientHeight 并对留白 Math.ceil；提交动画结束后重算仍直接 scrollTo，未过滤微小误差。重复写相同位置本身不证明位移。
- 下一步：记录等待状态→首个回复逐帧的用户消息 top、scrollTop、留白和缩放比例，确认是布局变化、滚动纠偏还是渲染差异后再修。不能直接加 1px 补偿。
- 必须保留：用户消息约 20% 锚点/80% 留白、短回复结束不跳底、三种跟随方式、已更改文件/队列上方 8px 间距、手动阅读不抢滚动与 10 轮分页。

### D. 与 feature/agent-memory 合并冲突——已解决并合入已提交版本

- 检查提交：本分支 `56c9cce10e5b3c0f37ff79e9e213f41c8ca0bdae`；本地及远端目标分支均为 `3478281c497b3e088dcaa7923bd970d8b400fa70`。
- git merge-tree 预检发现两个冲突文件：`apps/desktop/src/styles/messages.css`（对方改为导入共享 `@asterdesk/chat-ui/messages.css`，需迁移保留本分支样式修复）；`apps/desktop/test/queue-immediate.test.mjs`（双方新增测试重叠，应保留双方有效用例）。
- 本次后续经用户授权实际合并上述目标提交：思考限高样式迁入共享 chat-ui，双方队列测试保留。另修复运行时 assistant-tool-policy ESM 导入后缀，补齐立即发送测试夹具中的 queueSubmittingRef。
- 验证：JavaScript 全量构建、工作区类型检查通过；145 项定向回归和 Agent Host 85 项测试通过。桌面全套 3135 项：3018 通过、72 失败、45 跳过；失败名称与临时目录中运行的记忆分支原始提交失败文件集一致，无新增失败（共享 node_modules 的隔离源码对照，不是独立安装环境）。全套并非全绿。
- agent-memory 工作区还有未提交改动，本次未提交、复制或合入它们。未打包、未修改桌面快捷方式，真实桌面验收仍待进行。

### 已修复待桌面验证：队列旧轮次拒绝后发送/删除锁死

- 修复提交：`dd8c57673`，已推送。Sidecar 的领域错误码在 `data.errorCode`，桥接层现可识别明确的 `TURN_NOT_FOUND` 并返回未接受，让队列释放 uncertain receipt、等待原轮次收尾后正常派发或允许删除。
- 网络超时、丢失 ACK 等不明确结果仍受防重复保护；不按报错文字猜测是否送达。
- 新增真实桥接回归覆盖明确拒绝后删除、收尾后自动发送、已有 ambiguous 状态再次拒绝后解锁；合并前 102 项相关测试通过。
- 正在运行的旧包不会自动得到修复；本次未操作用户卡住的真实消息，恢复效果待更新桌面后测试。

### E. Markdown 星号/强调兼容——仅讨论，未实施

- 此前讨论过异常强调渲染的改法，用户担心误伤；没有批准全局在星号后插空格或全局替换 Markdown。
- 后续如继续，先收集具体原文和渲染案例，再限定处理范围；本项不是已确认的通用解析缺陷。

---

## 待用户验收：浏览器新标签页“常用网站”（2026-10-23）

- 新标签页增加“常用网站 / 根据浏览历史推荐”，按访问频次、最近访问时间展示最多 8 个网页，支持一键打开、逐项移除和二次确认清空；标题纯文本渲染，首字图标不请求外部图标服务。
- BrowserPane 在成功完成加载时记录 HTTP/HTTPS 地址；本机 `userData/browser-history.json` 异步串行保存，保留最多 100 条。过滤文件/内部页面和携带凭据或明显敏感参数的 URL，30 秒内重复加载不累加频次。新历史接口只允许内置 pi.browser 且仍检查 browser.cdp 权限。
- 当前没有旧版全局历史可迁移：从此版成功访问网页后开始积累，重启保留；移除后再次访问可重新进入推荐。此版记录完整页面加载，不将仅 hash/pushState 导航另计为访问。
- 验证：15 项历史/浏览器回归、类型检查、生产构建通过；真实 HTML + 模拟桥接浏览器夹具 12 项检查通过，含打开、移除、清空确认、失败恢复、文本安全、280px 窄布局；截图已检查。内置 BrowserPreview 因本会话无工作区不可用，改用独立 Edge 夹具；真实桌面仍待用户验收。
- 包：`apps/desktop/release-frequent-sites-20261023-134811/win-unpacked`；173 个资源、host/sidecar 及浏览器插件 HTML 核对一致，桌面快捷方式已更新。保留旧包/当前进程及此前未提交修复；未提交。

---

## 待用户验收：打断后工具分组重新显示步骤数（2026-10-23）

- 原因：ActivityGroup 在 `!turnActive && !isActive && !live && !open && toolStepCount > 0` 时渲染局部“·X 个步骤”，停止回合令此条件成立。
- 修复：移除普通工具分组的局部步骤计数，保持回合顶部用时/总步骤、工具标题/展开箭头及子代理统计不变；同步总计组件注释。
- 验证：41 项相关测试、类型检查与生产构建通过；真实 AssistantTurn SSR 覆盖运行中、单/多工具停止回合、有/无运行时结束记录，确认无局部计数且顶部总计保留。桌面打断场景仍待用户验收。
- 包：`apps/desktop/release-tool-group-count-20261023-132057/win-unpacked`；173 个资源及 host/sidecar 核对一致，桌面快捷方式已更新；包含此前未提交的 Git 图与审核行样式改动，未关闭进程、未删除旧包、未提交。

---

## 待用户验收：Git 提交图连续线与紧凑布局（2026-10-23）

- 用户反馈 Git 工作区图线逐行断开、作者换行、提交说明被推到右侧，希望接近 VS Code 的紧凑提交图。根因：通用列表规则覆盖图形行列定义和间距，SVG 原为 36px，缺少稳定的图形列宽。
- 新增共用 `CommitHistory`，工作区和项目详情共用连续 22px 行高、零行间隙、固定图形列宽；说明与作者同排，哈希弱化放右侧，完整信息保留在提示中。图形曲线坐标按 22px 高度计算，保留真实父提交/合并关系。工作区显示全部已加载提交，项目详情保留 6 条摘要。不新增后端历史分页。
- 验证：15 项相关测试、类型检查、生产构建通过。真实 CommitHistory 浏览器夹具 58 项检查通过，覆盖分支合并端点连续、行与 SVG 边界重合、作者单行、列宽一致、280px 窄面板无溢出、两处页面共用布局；截图已检查。真实桌面验收仍待用户确认。
- 包：`apps/desktop/release-git-compact-20261023-130555/win-unpacked`；173 个资源、host 和 sidecar 核对一致，桌面快捷方式已更新。保留旧包与当前进程；包含上一轮 Write/Edit 审核样式改动，两轮均未提交。
- 后续用户反馈圆点比文字偏低：上一轮遗漏普通节点与合并圆环的硬编码 `cy=18`，在 22px 行高下下偏 7px。已统一为 `GRAPH_HEIGHT / 2`（11px），保留连续线与单行布局。
- 补充验证：16 项测试、类型检查、构建及 61 项浏览器检查通过；新增普通节点/合并圆环与文字行框中心一致检查，覆盖宽窄工作区及项目详情。已查看修复截图，真实桌面仍待验收。
- 最新包：`apps/desktop/release-git-node-align-20261023-131418/win-unpacked`；173 个资源及 host/sidecar 核对一致，桌面快捷方式已更新，未关闭当前进程或删除旧包，未提交。

---

## 待用户验收：Write/Edit 附加审核摘要的对话区样式（2026-10-23）

- 用户反馈“已写入文件”下方 `A 文件名 +N` 行的布局、字号和样式与上方写入内容不一致。定位为独立的 ReviewChangeCard：继承侧栏式等宽字体、小号状态/统计、24px 缩进和默认隐藏箭头；它是附加审核入口，不是 Write 内容预览被替换。
- 仅修改 `chat-readability.css` 中 `.thread-content .review-change-card:not(.is-compact)`：取消卡片及展开内容额外左缩进，文件名/统计/差异内容采用对话工具行的字体、字号与行高；状态字母为轻量标记，展开箭头可见。保留增删语义色、路径省略、回滚状态与操作；不改侧栏 compact 审核列表或写入数据。
- 验证：20 项相关测试、类型检查与生产构建通过；真实 React ReviewChangeCard + ToolDetailBlocks 的浏览器夹具中，14 项检查通过（字体一致、无额外缩进、增删统计、窄容器长路径、实际点击展开、回滚入口、侧栏隔离），浅色截图已检查。桌面实际会话仍待用户验收。
- 测试包：`apps/desktop/release-review-readability-20261023-124907/win-unpacked`。173 个资源、host 和 sidecar 与当前构建核对一致，桌面快捷方式已更新；保留旧包和当前进程。本轮未提交。

---

## 用户验收通过、已批准提交：首条正文与展开状态的空步骤间距（2026-10-23）

- 已提交并推送基线 `b844759b3ec050b99e5db21e01c7854e99d3d9a8`，提交后确认远端一致、工作区干净，再开始本轮修复。用户确认图片粘贴卡顿修好、收起间距正常，但展开及首条正文仍可能偏大。
- 新定位：已结束的纯思考 ActivityGroup 返回 null，外层 `.turn-process-step` 未 hidden、仍占 flex 子项。上一轮只排除 hidden 步骤，漏掉实际空步骤；多个空步骤还会累加 gap。
- 修复：空步骤 `:empty` 退出布局；步骤容器仅含 hidden/空子项时也退出布局，不改变正文行高、实际工具内容或步骤计数。
- 验证：40 项相关测试、类型检查及生产构建通过。真实 AssistantTurn 静态渲染配合生产 CSS 的浏览器测量覆盖 5 种场景：流式首条正文、展开纯思考、收起思考、展开工具过程均为 8px；无用时栏的普通回答不新增栏位。真实组件中首条正文/展开工具过程修改前为 16px、修改后为 8px。另有合成结构验证多个空步骤累加；合成工具行夹具遗漏外层结构的失败未作为验收依据。真实桌面会话仍待用户验收。
- 新包：`apps/desktop/release-empty-step-20261023-123033/win-unpacked`；173 个资源及后端、sidecar 核对一致。桌面快捷方式已更新，未关闭进程、未删除旧包。本轮间距修复尚未提交。
- 后续用户验收：展开间距已修好，但用时下面首条实时思考仍偏低。定位到 `.turn-process-step > .tool-activity-thinking-inline` 遗留的 6px 顶部内边距补偿，现取消该补偿、统一 padding 为 0，不改正文/工具行行高。
- 思考行补充验证：41 项相关测试、类型检查、生产构建通过；浏览器文字 Range 测量确认额外 6px 偏移消失，思考与正文文字位置一致、外部 gap 均为 8px；上轮 5 项真实组件间距检查通过。
- 用户已确认“完美，修复好了”，批准提交推送空步骤与思考行修复。验收包：`apps/desktop/release-thinking-inset-20261023-123759/win-unpacked`，173 个资源及后端、sidecar 核对一致；桌面快捷方式保持指向该包，未关闭当前进程、未删除旧包。

---

## 已批准基线提交：用时与正文间距、计时缓存恢复（2026-10-23）

- 间距根因：折叠后全部子步骤 hidden，但高度为零的 `.turn-process-body` 仍占 flex 子项，内部 8px gap 加外部 8px gap 使最终正文间距变成 16px。现在仅将没有非 hidden 直接子项的步骤容器移出布局；保留流式、展开详情及插入用户消息。
- 用时消失：用户反馈切走再切回恢复。已用实际函数复现同一请求换运行 ID 后保留旧 endedAt/status、造成时间逆序并遮蔽历史兜底的缺陷；尚未捕获用户原轮次状态，不能断言其触发路径完全相同。现跨运行 ID 不继承旧终态，拒绝非有限开始时间，并对无效缓存使用有效历史时间；没有真实终止时间时不伪造用时。
- 验证：78 项相关测试通过（含 8 项计时回归及上一轮附件测试）；TypeScript、生产构建通过。当前生产 CSS 的浏览器测量显示流式、展开、折叠最终结论及无步骤正文的用时栏到正文块均为 8px，正文行高不变。
- 新包：`apps/desktop/release-turn-gap-timing-20261023-121659/win-unpacked`，包含上一轮旧会话附件优化；173 个资源及后端、sidecar 与包内副本一致。桌面快捷方式已更新，旧包/当前进程保留，未提交推送。
- 用户验收：收起后的间距正常，展开后仍偏大；旧会话图片粘贴影响输入问题已修好。用户批准先提交当前版本留出干净基线，再单独修复展开间距。此前浏览器夹具未覆盖所有真实展开内容，不能据其结果认定展开问题已解决；用时消失修复未收到单独验收结论。

---

## 用户验收通过、已批准提交：旧会话粘贴图片后输入卡顿（2026-10-23）

- 用户反馈：此前新会话已不卡，但旧会话粘贴图片后仍会卡；拖入桌面图片后打字正常。上一轮仅验证编辑区/预览稳定，未覆盖完整长历史后台链路，不能据此认为问题已完全解决。
- 确认的性能缺陷：`composerPasteFiles` 和 `composerImportFiles` 为校验 session ID，调用无分页的 `session.get`，读取、转换并序列化完整转录，实际仅使用 session 是否存在。粘贴提前显示临时图片，用户可能在该后台工作完成前开始输入；拖入保存完成后才显示附件，这一时序差异可能解释两者体验不同，但尚未端到端复现用户的 IME 停顿。
- 已修改：新增内部 `session.exists` RPC，按主键查询未软删除会话；两处附件入口改用此查询。保留空 ID、会话不存在、发送方/选择令牌和附件保存的既有检查；不修改编辑区 DOM、光标、预览和底部跟随。
- 实测（debug 后端测试，非完整桌面输入延迟）：空会话完整读取 301 字节 / 0.51ms；约 8MiB 历史完整读取与序列化 8,391,523 字节 / 296.79ms，新查询 15 字节 / 0.21ms。存在性查询在转录路径不可读取时仍成功，并拒绝软删除/缺失会话及无效参数。
- 验证：1 项真实后端长历史测试、39 项附件/粘贴测试全部通过（包含 6 项实际 IPC 回调测试）；TypeScript、release 后端和桌面生产构建通过。未把这些结果等同于旧会话实际卡顿已完全消失。
- 独立包：`apps/desktop/release-old-session-paste-20261023-115425/win-unpacked`；173 个构建资源、后端及 sidecar 与包内副本一致；桌面快捷方式已更新，未关闭现有进程，未提交推送。
- 待验收：同一张图片在原问题旧会话和新会话分别粘贴/拖入，图片出现后立即连续打字及中文组词；若仍卡，需要捕获该会话的 renderer/main 性能轨迹继续定位。

---

## 已批准提交：无项目会话 scratch 文件预览（2026-10-23）

- 确认 DeepSeek 提示的 FilesTab 请求 effect 中 `!root` 会提前拦截；另外组件渲染还有无项目直接返回空状态的第二处拦截，必须同时修复。
- 已修复：后端解析出的绝对路径与 `attachments/` 引用无需 workspace 即可读取并显示文件查看器；普通项目相对路径仍等待 workspace，文件树仍仅在有项目时加载。返回按钮回到无项目空状态，不重放已处理请求。
- 不拼接 scratch 路径，不改 fsResolveRef / fsRead 的后端允许范围和授权检查；读取失败正常显示错误。
- 验证：6 项新增 FilesTab 执行测试和 10 项后端文件访问边界测试合计 15 通过、1 跳过（本机不允许创建符号链接）；6 项真实 React 浏览器检查通过；TypeScript、构建、diff 检查通过。浏览器检查使用模拟 IPC 结果，不能代替真实桌面链接验收。
- 新包：`apps/desktop/release-scratch-preview-20261023-112006/win-unpacked`，173 个资源与 ASAR 一致；桌面快捷方式已更新，未关闭当前进程；用户已批准本轮提交推送。

---

## 已批准提交：工具结果灰框与上下文圆环首帧（2026-10-23）

- 折叠工具结果标签（含 Read 行数/行号）缩为 12px 字号、1.4 行高、左右 4px 内边距；默认字号下灰框高约 16.8px，保留字号缩放，文件路径和展开正文不变。
- 已复现根因：ContextUsageInspector 在会话间复用 DOM，百分比先更新，而颜色和 stroke-dashoffset 仍从上一会话动画过渡。96% 会话切到 43% 时，首帧数字 43%，弧长仍为 96%；不是压缩实际突然变满。
- 修复：按 activeSessionId 为内部指标组件设 key，切换会话重置圆环及弹窗状态；同一会话内更新仍保留动画。浏览器确认首帧、下一帧与稳定帧颜色/弧长一致；灰框尺寸检查通过，共 4 项。
- 验证：新增 2 项回归通过；本次相关测试 48 项、47 通过，剩余 context-usage-percent 的窄工具栏 CSS 断言为基线问题（测试与失败依赖 composer-menus.css 均未改动、与 HEAD 一致）。TypeScript、构建和 diff 检查通过。
- 新包：apps/desktop/release-context-badges-20261023-110115/win-unpacked；173 个资源与 ASAR 一致，桌面快捷方式已切换。未关闭当前进程；用户已批准本轮提交推送。

---

## 已获用户验收：图片粘贴（2026-10-23）

- 已修复代码路径：纯图片立即附加时不再重画 contenteditable；连续粘贴保留现有附件对象、ID 和 blob 预览；保存后图片仍为独立附件，不重新写入正文 token。
- 预览元数据变化时直接沿用本地图片源，不先卸载缩略图，也不重复读盘/base64 解码。
- 图片保存期间允许继续粘贴，使用任务计数等待所有保存完成；失败仅移除本次临时附件，不误删其他待保存图片。
- HTML 图片回退在第一次 await 前阻止默认粘贴并保留编辑器引用，避免 React 清空 currentTarget 后插入失败；回退读取期间切换会话不会把图片插入新会话。
- 验证：6 项新增异步行为测试通过；真实 React 草稿/附件/预览 Hook 的浏览器 8 项检查通过，保存前后文字节点、选区和图片节点保持，模拟 composition 期间不改正文，额外图片读盘/缩略图移除均为 0。用户桌面实测反馈“完美，不卡了”，并批准提交推送。
- TypeScript、构建、diff 检查通过；扩展回归 343 项、340 通过。3 项基线失败：composer-toolbar-alignment 的光学对齐断言（测试及全部依赖与 HEAD 相同），以及此前已确认的 transcript-settle / transcript-style 两项；未改滚动源码，25 项真实 Hook 滚动浏览器回归通过。
- 新包：`apps/desktop/release-image-paste-20261023-102935/win-unpacked`；173 个构建资源与 ASAR 一致，桌面快捷方式已切换。保留旧包和当前运行进程；用户已验收并授权提交推送。

---

## 阅读说明

每个问题标注了三种确定度，请按此判断可信程度：

| 标记 | 含义 |
|---|---|
| **已定根因** | 我在源码里找到了具体位置和成因，能指出文件行号 |
| **有线索** | 有代码证据指向某个原因，但未实测验证 |
| **待定位** | 只知道现象，多次尝试均未找到根因 |

---

## 一、滚动体系（最优先，也是历史包袱最重的一块）

> **2026-10-23 本轮修复已获用户桌面验收，批准提交推送。** 初版“纯占位变化冻结滚动”造成文件栏遮挡，以下规则取代初版记录。
>
> - 手动回到底部恢复跟随的修复保留；箭头按用户要求从 48px 改为独立的 24px 阈值，不改变 34px 手动回底判定。
> - 首次发送按用户消息顶部定位到标题栏以下可阅读区约 20%，不再减去消息高度。短回复结束保留尚未消耗的留白，正文自然触底再交接到跟随。
> - 已修改文件与队列都包含在 composer-dock 测量中；跟随时浮层高度变化重新定义底部并保留 8px 间距，不再冻结到下个 token。留白阶段先消费留白，手动阅读不抢滚动。
> - 切回未手动释放跟随的会话时清除初始提交留白并定位最新正文；输入框高度改为 useLayoutEffect 随会话发布，并同步通知当前对话，避免先遮挡再等待恢复。
> - 普通鼠标点击正文不再误释放跟随，仅真正滚动条区域主键按下接管鼠标滚动，保留 wheel/touch；真实 Hook 浏览器 25 项检查通过，覆盖连续流式自然触底。
> - 空运行状态只隐藏状态行，不清空“用时 → 正文”的父容器间距；统一为 8px，四种状态浏览器测量通过。
> - 目标会话缓存正文与文件摘要同帧显示，不再等待 selectingSessionId 后台校验结束才插入文件栏；真实组件连续三次切换首次间距 8px、校验完成正文位移 0。
> - 每页仍为 10 轮对话；无已加载消息锚点的压缩记录等待对应分页，不再堆到顶部。保留锚点、折叠锚点与分页去重测试通过，不删除历史记录。
> - 验证：TypeScript 通过；扩展测试 211 项、209 通过，剩余 2 项为此前已对照 HEAD 确认的基线失败。本轮用户反馈“可以了”并授权提交推送。
> - 最新验收包：apps/desktop/release-paging-summary-20261023-094608/win-unpacked；173 个构建资源与 ASAR 一致，桌面快捷方式已更新；旧包与当前进程保留。


这一类问题的共同背景：**「往上顶」和「底部跟随」是两套逻辑，却各自独立决策**，修一处必坏另一处。

### 1.1 「N 个文件已更改」出现时正文往上顶

| 项 | 内容 |
|---|---|
| 确定度 | **有线索** |
| 现象 | 输入框上方出现「1 个文件已更改」的一瞬间，对话区其他消息被整体往上顶一下，之后恢复正常 |
| 相关文件 | `apps\desktop\src\features\chat\composer\ComposerChangesSummary.tsx`<br>`apps\desktop\src\components\Composer.tsx` |
| 历史 | 这是 `cc6a01a4c`（已回退）试图修复的问题之一，但那次改动引入了「流式输出不跟随底部」的回归 |
| 关键教训 | 当时用 `dockGrew = current.clientHeight < previous.clientHeight` 判断输入框变高，**漏掉 `!contentGrew` 条件**，导致「流式内容顶满 + 输入框同时变高」被误判为输入框变高，于是跳过 `followScrollNow()`，正文溢出对话区 |
| 为什么没修 | 你明确说过「往上顶和底部跟随应该一起修」，不接受单独修这一处 |

### 1.2 手动滚动后，滚回底部不再跟随

| 项 | 内容 |
|---|---|
| 确定度 | **已定根因** |
| 现象 | 只要用户手动滚动过对话区，之后再滚到最底部，新的流式输出也不会自动跟随，而是溢出对话框 |
| 唯一例外 | 点「到达底部」箭头能恢复；以及「发出消息 → 80% 留白 → 自然输出到底部」这条路径正常 |
| 相关文件 | `apps\desktop\src\features\chat\transcript\hooks\useTranscriptScroll.ts` |
| 根因方向 | `pinnedRef` 有约 24 个写入点，`handleScroll` 的重贴底判断（`el.scrollHeight - el.scrollTop - el.clientHeight <= TRANSCRIPT_REPIN_THRESHOLD_PX`）与「手动滚动优先」标志互相覆盖 |
| 你的要求 | 「箭头先别改」——不能用调阈值的方式绕过 |
| **修复史（git 实证）** | `git log` 里这条被修过 **4 次**，全体集中在 2026-10-21 晚上约 3 小时内：<br>`bc9e3d616` 19:29 — resume bottom follow when the reader scrolls back down<br>`50265dbe1` 21:10 — ...when the reader scrolls back down **mid-reserve**<br>`134b47c00` 21:40 — ...on **pure scroll geometry, not gesture timing**<br>`bccfd6d47` 22:06 — ...**repin under a live reserve**<br><br>另有 `958b07fe3` fix(transcript): respect manual bottom follow（10-18）属于更早的同类尝试。<br><br>**四次修改，四个不同的判断依据**：首次直接修 → 限定 mid-reserve → 改判手势时序→纯滚动几何 → 再改 live reserve 下的重贴底。每次都在换一种「怎么算到底了」的算法，从未动过 **那张控制跟随开关的状态表**（见 1.3）。随后 `97de96b3f` revert 整块回退。<br><br>**这个模式说明：根因不在判断阈值、不在手势时序、不在滚动几何，而在「谁拥有跟随权」这个所有权没有单一入口。** |

### 1.3 滚动决策分散在 14 处（结构性根因）

这是 1.1 和 1.2 的共同根源，也是我建议一次性重构的目标。

`useTranscriptScroll.ts` 里移动滚动位置的决策点分布：

| 函数 | 位置 | 用途 |
|---|---|---|
| `followScrollNow()` | `:438` `:633` `:734` | 三处调用，各自判断是否跟随 |
| `scrollToBottom()` | 5 处 | 强制到底 |
| `restoreHistoryAnchor()` | `:479` `:717` | 恢复历史锚点 |
| `scheduleFollowScroll()` | `:600` `:685` | 延迟跟随 |

**已约定的重构方向**（尚未动手）：

```
统一为一个滚动控制入口，分三个阶段：
  留白阶段   —— 只消耗留白，不允许普通底部跟随介入
  触底阶段   —— 按正文底边是否到达输入框上沿判断，单向切换到跟随
  手动阅读   —— 用户滚动优先，暂停自动定位
所有动画帧、尺寸观察器都经过同一判断，不各自设置滚动目标
```

**另一个必须同时修正的口径问题**：当前定位参数是滚动区顶部的 **18%**，并不是「扣除输入框后的 80% 可读区域」。这两个计算口径不一致，会导致留白判定在不同窗口高度下表现不同。修复时应统一。

---

## 二、侧栏

### 2.1 展开项目分组时，上方项目区域整体被压缩（跳动）——**已修复**

| 项 | 内容 |
|---|---|
| 状态 | **已修复**（`e302f1287`，2026-10-22），2026-10-23 复核确认 |
| 现象（历史） | 点击展开某个项目下的会话列表时，**上方整个项目分栏区域被压缩一下**，然后恢复 |
| 根因（历史） | `sidebar-threads.css` 用 `grid-template-rows: 0fr → 1fr` 做折叠动画；`1fr` 的含义是「分配剩余空间」。父容器 `.sidebar-session-groups` 是 `flex: 1 1 0`（`min-height: 0`），展开时高度被重新求解，把上方内容挤走 |
| 修复方式 | 给项目分栏加上 `.sidebar-project-groups` 修饰类，把父容器从 `flex: 1 1 0` 改成 `flex: 0 0 auto`（`overflow: visible`、`max-height: none`），让整列按内容高度撑开、不再参与压缩 |
| 代码位置 | `apps/desktop/src/styles/sidebar-threads.css:180-192`；注释原文：<br>`/* Never shrink, never get a height budget. flex-basis: auto keeps the height at content size in both axes of the flex algorithm. */`<br>`/* ... so expanding Sessions can never compress the project rows into a tighter pitch. */` |
| 修复提交 | `e302f1287 fix(sidebar): scroll the column as one surface so no section squashes` |
| 备注 | 之前记为「建议方案：动画期间固定高度」是绕路；实际采用了更干净的「父容器不参与 flex 压缩」，不需要改 JS 动画控制 |

### 2.2 内联代码的红色虚线下划线（观感问题）

| 项 | 内容 |
|---|---|
| 确定度 | **已定根因** |
| 现象 | 助手消息里每个文件名的内联代码下方都有虚线，密集成片后像满篇报错 |
| 根因 | `apps\desktop\src\styles\chat-links.css:18-23` |
| 代码 | ```css
.chat-code-link code {
  color: var(--ds-text-secondary);
  text-decoration: underline dotted;   /* ← 常驻虚线 */
  text-decoration-color: color-mix(in oklab, var(--ds-text-secondary) 70%, transparent);
}
``` |
| 设计意图 | 文件开头 `:8` 注释：`Inline-code file/URL refs: keep the code-chip look, add link affordance.`<br>即「长得像文件路径的内联代码 = 可点击的预览入口」，点击能在右侧工作区打开文件 |
| **已排除的误判** | ① 不是拼写检查：`electron/` 里**没有任何** `spellcheck` 配置，且消息正文没有 `contentEditable`<br>② 不是 `spellCheck={false}` 漏加：那 40 多处全在**输入框**上<br>③ 不是 CSS 波浪线：全项目搜 `wavy` **零结果** |
| 建议方案 | 改为悬停才显示，保留可点击性、消除常驻噪音：<br>```css
.chat-code-link code { text-decoration: none; }
.chat-code-link:hover code { text-decoration: underline dotted; }
``` |
| 状态 | 你已同意方向（「行」），但我当时转到重连问题，**尚未实施** |

---

## 三、输入框 / 图片

### 3.1 粘贴图片后打字卡顿

| 项 | 内容 |
|---|---|
| 确定度 | **待定位** |
| 现象 | 复制图片到输入框后开始打字，输入法会卡住；图片加载完成时卡顿最明显 |
| 历史尝试（**全部无效**） | ① 怀疑重复解码 → 无效<br>② 签名含 `value` 短路 → 无效，且引入「新对话粘图看不到预览」「发送后文字残留」<br>③ 改用 token 签名 → 仍卡<br>④ A+B+C 方案（`image-preview.ts` 降采样 / idle 预热 / 400KB 阈值）→ 部分改善，但仍卡 |
| 当前状态 | 全部回退到 `636551393` 基线，`image-preview.ts` 不存在 |
| 你的决定 | 「先别修了」 |
| 下一步需要 | 运行时探针：统计每次按键触发的 effect 次数与耗时。**没有实测数据不应再改**，前四次都是盲改 |

### 3.2 新对话粘图看不到预览，旧对话能看

| 项 | 内容 |
|---|---|
| 确定度 | **有线索** |
| 现象 | 在未绑定会话的新对话里粘贴图片，输入框看不到缩略图；在已有对话里粘贴正常 |
| 根因方向 | `apps\desktop\src\features\chat\composer\hooks\useComposerDraft.ts`<br>`:126` `const referenceSessionId = activeSessionId ?? "";`<br>`:163` `filter((fileReference) => fileReference.sessionId === referenceSessionId)`<br>而粘贴路径 `useComposerAttachments.ts:138`：<br>`const sessionId = sourceSessionId ?? (await materializeDraftSession());`<br>**新对话会拿到一个新生成的 id，与过滤用的 `""` 不一致** → 引用被过滤掉 → 无预览 |
| 为什么吻合 | 完美解释「旧对话能看、新对话看不了」这个区分 |
| 修复方向 | 把 `referenceSessionId` 的 `""` 与 `materializeDraftSession()` 返回的 id 统一（或粘贴后立即把 activeSessionId 落定） |
| 注意 | 这条与 3.1 的两次失败尝试**同源**（都在 `useComposerDraft` 的引用过滤链上），修改时需一并验证 |

### 3.3 发送后文字残留在输入框

| 项 | 内容 |
|---|---|
| 确定度 | **待定位** |
| 现象 | 消息发出后，输入框里的文字没有被清空 |
| 相关位置 | `Composer.tsx` `:197` `clearDraftForKey`、`:200`/`:223` `commitEditorDom`、`:438` `clearDraftForKey`<br>`useComposerDraft.ts:619` `clearDraftForKey` 内部执行 `paintCurrentDraft(ref.current, "")` + `setValue("")` |
| 推测方向 | 调用次序与 React 提交时序冲突——清空后又被一次重绘写回 |
| 备注 | 此问题在 3.1 的实验版本里出现过，回退后可能已消失，但**未单独验证** |

### 3.4 侧栏拖拽宽度没有记忆

| 项 | 内容 |
|---|---|
| 确定度 | **待定位** |
| 现象 | 对话区和工作区都打开时拖窄对话区，切换会话再回来，宽度恢复默认 |
| 你的原话 | 「对话区和工作区都打开情况下的拖拽没有记忆能力吗，我都拖拽变窄了，但是切个会话再回来对话区就又恢复了」 |
| 备注 | 需要确认宽度是否应按会话记忆，还是全局记忆 |

---

## 四、上下文压缩（你正在测的这块）

### 4.1 压缩记录偶发丢失 / 未插入到发起位置

| 项 | 内容 |
|---|---|
| 确定度 | **待定位** |
| 现象 | 异步压缩完成后，对话里有时能看到「上下文自动压缩」记录，有时**直接丢失**；且未插入到发起压缩的那个位置 |
| 你的原话 | 「不是完全不显示，是有时候会显示，有时候就丢了」 |
| 已知实现 | 该项目是**异步**压缩：压缩在后台准备，完成后在安全边界安装 |
| 相关测试 | `test/context-compaction.test.mjs`、`test/retry-status-order.test.mjs`（后半段覆盖「后台压缩提交 ledger 但不恢复缓存的重试状态」） |
| 相关位置 | `useTranscriptScroll` 的 `enterDisclosureReading`、`AssistantTurn.tsx` 的 `CompactionRow`（`:692`） |
| 备注 | 已修复的部分：压缩记录能折叠、压缩图标已统一。**丢失问题本身未修** |
| 验证建议 | 测的时候注意区分「偶发丢失」和「插入位置错误」，这是两个可能独立的问题 |

---
## 五、Turn 首行间距（用时 / 重连 / 首思考 / 首正文）——**已解决，保留记录**

> 状态：**已修复并在真机验证通过**（`d645b473f`，2026-10-23）。原文的「暂停」状态作废。
> 下面的 5.1-5.5 是修复前的排查记录，**保留用来说明为什么之前一直修不好**；
> 5.6 是转折点（用户提出的「两套行间距」洞察），5.8 是最终结论。

### 5.1 现象与目标

| 项 | 内容 |
|---|---|
| 现象 | 「用时・N 步骤」下面那条首行，间距和正文行间距不一致。折叠态正常，展开态/首行偏大；调小后首思考行又比正文偏上 |
| 目标 | 首思考行、首正文行、重连行三者文字起点对齐正文行间距 |
| 确定度 | **已解决**，见 5.8 |

### 5.2 已确认为事实的部分（别再重新查）

**实测像素（离线，对 built CSS）** —— 以「时钟行底边」到「文字墨迹顶部」为口径：

| 行类型 | 距时钟 |
|---|---|
| 重连行 `.working-indicator-label` | **6px** |
| 首正文行 `.prose-chat p` | **21px** |
| 首思考行 `.tool-activity-thinking-inline` | **21px**（加上 `padding-top` 后） |

**12px vs 13px**：`padding-top: 12px` 时思考落到 21px（与正文相等）；13px 时 22px（偏下 1px）。但用户观感反馈与这个数字不一致，说明**离线测量口径和真实 DOM 有偏差**，这是没修下去的根本原因。

**结构事实**：

* 思考行有两个来源，**是两个不同节点，不能合并处理**：
  * 独立思考行：`ActivityGroup.tsx:528-531`，组件直接 return，父级是 `.turn-process-step`
  * 分组内思考行：`ActivityGroup.tsx:583`，在 `.tool-activity-group` 内
* `.tool-activity-group` 自带 `margin: 7px 0`（`messages.css:2346`），会与子项 padding 叠加
* `.message-row` 自带 `padding: 12px 0`（`messages.css:7-10`）
* `.turn-process` 有 `gap: 8px`（`messages.css:3913`）

### 5.3 已经试过、确认无效或更坏的改法

| 改法 | 结果 |
|---|---|
| 只把 `.turn-process.open > .turn-process-body` 的 `padding-top: 8px` 改 0 | 间距变 **4px**，反而更窄 |
| 给空阶段行加 `display: none` | 展开/折叠对了，但首思考行/正文偏移 2px，且正文从 21px 掉到 13px |
| 把两种思考行拆成两条规则，独立行加 `padding: 12px` | 用户看「偏下」 |
| 同上改 `padding: 13px` | 用户看「偏上」 |
| 加 `align-items: flex-start` + `line-height: var(--leading-prose)` | 无可见效果 |

### 5.4 下次的正确查法（关键）

**不要再靠离线 HTML 模拟。** 这次失败的核心原因是：探测实例每次自行退出（无 `requestSingleInstanceLock`），只能拿模拟结构测，而模拟结构与真实 DOM 有偏差。

下次做法：

1. 在 `TurnProcess.tsx` 与 `ActivityGroup.tsx` 的思考行渲染处临时加 `data-probe-*` 属性（带 `outerHTML` 片段）
2. 让用户开 DevTools，粘贴一段**只读**脚本，打印真实层级与 `getComputedStyle` 关键值
3. 拿到真实数据后再改，**一次只改一个变量**

### 5.5 硬约束（用户明确要求）

> 「因为用时重连修了好久，别再把这个修坏了」

* 重连行（`chat-shell.css:400` 附近）与空阶段行的既有逻辑**已稳定，不要动**
* `chat-shell.css:411` 那段注释明确写了「`display:none` 会让思考/工具/正文偏移几像素」，是历史修复记录
* 改这个区域前必须先备份，并准备好一键 `git checkout`

### 5.6 2026-10-22 夜：用户提出的关键洞察（**下次从这里开始**）

> 用户原话：「我好像知道为什么首个思考消息和首个正文消息距离用时的间距比较大了，因为用时·步骤展开的行间距就是大的，然后折叠起来是正常正文行间距，然后输出过程中默认是展开态，其实还是能点击收起的，收起就正常了。」

**范围收窄：只看「用时·步骤」行 → 首条消息（首思考或首正文）这一处间距，别碰其他地方。**

这个判断把问题从「首行偏移」重新定义成「展开态与折叠态是两套不同的间距」。

| 状态 | 用户观察 |
|---|---|
| 折叠态 | 间距正常，等于正文行间距 |
| 展开态（流式输出默认） | 间距偏大 |
| 展开态手动点收起 | 恢复正常 |

**与源码的对应关系**（`messages.css`）：

* `.turn-process.open > .turn-process-body` → `padding-top: 0`（:3952-3957，注释说明已去掉重复的 8px）
* `.turn-process.active:not(.open) > .turn-process-body` → `padding-top: 8px`（:3964+）
* `.turn-process` 自带 `gap: 8px`（:3911-3916）
* `.turn-process-body` 自带 `gap: 8px`（:3948）

按字面：展开态 = 外层 gap 8 + 内层 padding 0 → 8px；流式中 = gap 8 + padding 8 → 16px。

**矛盾点**：用户说展开态更大，但字面计算正好相反（16 vs 8）。说明展开态还有别的贡献没被算进去（`.tool-activity-header` 的高度、`overflow-clip-margin`、或 `--chat-transcript-line-height` 24.5px 的对齐），**这一点没查清，不要凭字面改**。

### 5.7 新需求：输出过程中「用时·步骤」不可点击

> 「顺便输出过程中点击用时·步骤不要有反应」

现状：流式输出期间该行默认展开，但仍可手动收起（用户已确认可点）。

期望：流式期间点击无反应（禁用交互），等输出结束、结论出来后才允许展开/收起。

相关代码：`TurnProcess.tsx:181` `const processOpen = hasBody && disclosure.open;`、`:200` 附近的 `<button className="tool-activity-header">`。

**已实现（`d645b473f`）**：箭头的渲染条件本来就是 `hasBody && !isActive`（`TurnProcess.tsx:220`），按钮的 `disabled` / `onClick` / `aria-expanded` / `aria-controls` 全部改成同一个条件，做到「箭头出现 = 可点击」。

### 5.8 最终结论（`d645b473f`，真机验证通过）

两个独立原因叠在一起，不是一个：

**A. 流式中那一档多了一层 padding（导致偏大）**

| 状态 | 选择器 | 外层 `.turn-process` gap | body `padding-top` | 合计 |
|---|---|---|---|---|
| 展开 | `.turn-process.open > .turn-process-body` | 8px | 0 | 8px |
| **流式中**（原） | `.turn-process.active:not(.open) > .turn-process-body` | 8px | **8px** | **16px** ← 元凶 |
| 已结束折叠 | 无修饰类 | 8px | 0 | 8px |

修法：把流式中那条的 `padding-top` 从 `8px` 改为 `0`，三态统一为 8px。
原注释写着「give the live body the same separation the open state has」，但展开态本身就是 8px，再加 8px 反而变成 16px——**注释描述的目标和代码实际效果是反的**。

**B. 思考行比正文高 6px（导致改完 A 后偏上）**

* 正文包在 `.message-row` 里，而 `.message-row.assistant { padding-block: 6px; }`（`messages.css:3899`）自带 6px 上边距
* 独立思考行是裸的 `tool-activity-thinking-inline`，被 `padding: 0`（`messages.css:2405-2410`）压成 0

修法：`padding: 6px 0 0`——**借用正文行同一个 6px**，而不是再自己编一个「步骤间距」数值。

**为什么之前修不好**：一直在拿离线 HTML 模拟定数值（12px / 13px 来回摆），而真实 DOM 里 A 和 B 是叠加的，单独调任何一个都会让另一边错位。这次拆成两个独立变量、各自对齐各自的参照物（8px 对 gap、6px 对 `.message-row`）才稳定。

**硬约束仍然有效**：`chat-shell.css:400` 附近的重连行与空阶段行逻辑**没动过**，本次两处改动都在 `messages.css` + `TurnProcess.tsx`。

---

## 六、其他待确认项

| 问题 | 状态 |
|---|---|
| 队列消息拖拽后不换位，只重叠并弹回原位 | 已修复（`queue-drop-interaction.test.mjs`、`queue-drop-geometry.test.mjs` 覆盖），但**未在真机复测** |
| Git 界面不实时刷新（提交推送后仍显示有文件、tab 错位） | 部分修复：活动标签可见性已加 `activeTabId` 依赖；**Git 主动刷新未做** |
| 内置浏览器页签拖动 / 超边界无法关闭 | 页签滚动已修，**拖动重排未实现** |
| AI 与用户抢浏览器控制权 | 已排查未定位，你当时说「排查不到就算了」 |
| 队列消息碰上流式输出时闪动、显示两条相同队列消息 | 只做了分析，**未修** |

---

## 附：已完成（区分用，不要再重复修）

下表分为两档，**只有第一档是我在本次会话里亲自改动并验证过的**。

### A. 本次会话亲手改过并验证

| 项 | 提交 | 验证方式 |
|---|---|---|
| 重连横幅改到内容末尾（跟随最新） | `97afa1f4c` — `TurnProcess.tsx` | `tsc --noEmit` exit 0；包内 JS 顺序实测 `phase AFTER body: true` |
| 左侧 hover 条加高到 30px（`padding`/`gap` 未动） | `97afa1f4c` — `sidebar-threads.css` | 包内 CSS 实测 `min-height:30px` / `padding:3px 6px 3px 4px` / `gap:1px`；42 个侧栏测试全过 |
| Turn 首行间距（流式中 16px→8px）+ 首思考行补 6px 上边距 | `d645b473f` — `messages.css` | 真机重启验证通过（用户确认「完美改好了」）；`tsc` exit 0；包内 CSS 命中 `padding-top:0` 与 `padding:6px 0 0` |
| 流式输出中「用时·步骤」不可点击 | `d645b473f` — `TurnProcess.tsx` | 与箭头渲染条件 `hasBody && !isActive` 统一；真机验证通过 |
| 侧栏展开项目不再压缩上方区域 | `e302f1287` — `sidebar-threads.css` | 代码审阅：`flex: 0 0 auto` + 注释明确针对该症状；用户确认已修 |

### B. 来自提交历史，但我**未逐条验证行为**

以下只能证明「有过对应提交」，不能证明「当前行为正确」。你测的时候如需我把某条实测，告诉我。

| 项 | 对应提交（git 实证） |
|---|---|
| 常驻光标 + 页签高亮 + 工具行通俗文字 | `636551393` fix(desktop): make agent browser activity visible and readable |
| 滚动所有权统一 + 压缩图标统一 | `b919cf1d3` fix(desktop): unify transcript scroll ownership and compaction icon |
| 首个思考消息偏上 4px | `6cc8c7169` fix(chat): stop the first thinking row from sitting 4px high |
| 空槽位保留在流内（行交接不位移） | `66e691db4` fix(chat): keep the empty runtime slot in flow so row handoffs do not shift |
| 引导消息不进滚动锚点 | `11f212376` fix(chat): keep steering prompts out of the scroll anchor so streaming never jumps |
| 提交后预留 80% 空白 | `b28864454` fix(chat): reserve space after prompt submission |
| 流式消费留白 + 引导消息锚定 | `ce51f3fa2` fix(chat): let streamed output consume the reserve and anchor on steering prompts |
| 重连阶段停在引导提示下 | `c11bf21e8` fix(chat): dock the live runtime phase under the steering prompt |
| 浏览器 / 工作区交互修复合集 | `c8bd20276` fix(desktop): checkpoint chat browser and workspace interaction fixes |
| 工作区拖拽把手在原生视图下可触及 | `8c0de3348` fix(workpanel): keep the dock resize handle reachable under native views |
| 忽略目录名下的 git 跟踪文件仍可见 | `24e7ceb0e` fix(workspace): keep git-tracked files visible under conventionally ignored dir names |

### C. 历史压缩摘要里提到、但 git 历史搜不到明确提交

这几条你之前确认过效果，但我在当前 `feat/git-repo-ui` 的历史里**没找到对应提交**（可能在被排除的 UI 分支或更早历史）。**不当成已修复对待：**

- 队列直接编辑、Ctrl+Enter 队首发送
- 按对话组分页（默认 10 组）
- 工作区按会话绑定
- 右侧工作区动画对齐左侧
- 图片粘贴身份（id 复用）
- 重连文案合并为一条、不持久化

---

## 建议的处理顺序

按「你每天遇到多少次」排，不按「我改起来多容易」排。

### 第一优先：滚动（每天都在用）

1. **1.3 + 1.1 + 1.2 一起改** —— 滚动统一重构。这三条是同一个结构性问题：
   - 1.2 手动滚动后不跟底 —— 你反馈过多次
   - 1.1 「N 个文件已更改」往上顶 —— 上一次单修这条，把 1.2 改坏了
   - 1.3 14 处决策点分散 —— 1.1 和 1.2 的共同根源
   单修任何一条都会再次弄坏另一条。必须一次做完，并且要先出完整方案再动手。

### 第二优先：能确定性验证的

2. **3.2 新对话粘图无预览** —— 有代码级线索（`useComposerDraft.ts:126` vs `useComposerAttachments.ts:138`），是这批里唯一能靠对照实验确认的
3. **4.1 压缩记录偶发丢失** —— 你需要先能稳定复现，否则无法验证修没修

### 第三优先：观感，但风险低

4. **2.2 内联代码下划线** —— 纯 CSS 一处，零逻辑风险，随时可做

### 已不在待办（2026-10-23 清理）

* ~~2.1 分组展开跳动~~ → 已由 `e302f1287` 修复
* ~~五、Turn 首行间距~~ → 已由 `d645b473f` 修复并在真机验证
* ~~5.7 流式中「用时·步骤」可点击~~ → 已由 `d645b473f` 修复

### 最后：缺数据，不能再盲改

6. **3.1 粘图卡顿** —— 四次尝试全部无效，必须先有运行时探针（每按键 effect 次数与耗时）才有下一步

### 待确认，可能不是 Bug

7. **3.4 拖拽宽度记忆** —— 需先确认：宽度应该按会话记忆，还是全局记忆？

---

## 关键教训（避免重复踩坑）

1. **`dockGrew` 必须带 `!contentGrew`** —— 只按 `clientHeight` 变小判断，会把「流式顶满 + 输入框变高」误判为输入框变高，破坏底部跟随。这是 `cc6a01a4c` 的教训。
2. **改 CSS 前先确认选择器的作用范围** —— `sessions.css` 的 `gap: 8px` 同时命中分组之间、分栏到首行、以及相邻行；按选择器拆分时以为只影响行间，实际把项目文件夹内的行距也改了。
3. **改样式前先看 `chat-shell.css` 的空槽位注释** —— 那段注释记录了「`display:none` 会导致首个思考行偏上」的历史修复，直接移动/删除元素会复发。
4. **不要用 `git stash` 做对照实验** —— 曾导致 5 个文件变成 `UU` 冲突状态，构建报 `Unexpected "<<"`。改用备份副本。
5. **`electron-vite build` 失败后 `electron-builder` 仍会用旧产物打包** —— 必须检查每步 exit code，否则会给出无效版本。
