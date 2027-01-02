# 插件编辑界面

> **翻译说明：** 本页与 [英文源规格](/spec/07-plugins/plugin-editing-surfaces) 同步；歧义以英文为准。

本页补充 manifest、面板桥、主题 API 和权限矩阵，对应
[英文契约](../../../spec/07-plugins/plugin-editing-surfaces.md)及
[架构决策](../../../adr/plugin-editing-surfaces.md)。

## 编辑器布局与放置

工作面板贡献可声明 `layout: "focus" | "wideSplit" | "split"`、`sidebarEntry: boolean`；
侧栏贡献可用 `dockTarget` 指向另一个合法局部视图 ID。目标是当前可用的同插件工作面板时，
打开该面板；不可用则回普通侧栏页。`sidebarEntry` 复用同一工作面板，不再创建独立页面。
这只是导航复用，不是上游全局配对入口的共享 document/配对关闭协议。

`focus` 收起侧栏并最大化工作面板；`wideSplit` 收起侧栏、扩大工作面板但保留最小聊天宽度；
`split` 沿用用户分栏偏好。只有当前本地会话中可见的 focus 编辑器可调用
`view.setLayout({ mode: "focus" | "split" | "exit" | "trial" })` 或
`view.setLayout({ mode: "edit", width?: number })`；width 只允许用于 edit，且须为有限正数。
edit/exit/trial 回到分栏，edit 可临时覆盖宽度。离开标签/会话后清除，不写侧栏或停靠偏好。

`view.setPlacement({ placement: "docked" | "detached" })` 另需当前 `ui.panel` 及可信手势：
必须从 click/key 同步处理栈在 await 之前发起；旧同步桥拒绝。只有新建的显式 focus 编辑器
启用原生 surface，普通贡献和浏览器面板仍默认 webview；不迁移或重载已有 document 来假装保状态。
脱离/回停靠保留 document、sender、分区和未保存输入。每插件至多一个脱离视图，不参与普通 LRU；
关闭独立窗时仅在原标签仍占有停靠位置时恢复，否则隐藏 document，不抢其他标签。
移除上下文、卸载、崩溃及主窗口销毁清理窗口与 document。`view:placement` 通知 `{ placement }`。
身份、scope、本地会话、权限和入口均由 Main 核定，payload 自报身份/手势无效。
停靠原生视图仍遵守阻塞弹层隐藏规则。


## 主题预览

`pi.themes.preview?(input): Promise<Record<string, unknown>>` 和面板通道
`themes.preview` 需要当前有效的 `ui.theme`。参数包括 `action`、`css?`、
`base?: "dark" | "light"`、`scene?`、`width?`、`height?`、`component?`、
`states?: string[]`、`x?`、`y?`。

- `capabilities` 返回版本、场景、状态与限制，`liveCanvas: false`。版本 1 场景为
  `shell`、`chat`、`settings`、`components`。
- `render` / `interact` 返回合成组件信息以及 `image`（PNG data URL）、`width`、`height`。
- `components` 返回可见合成组件；`inspect` / `hitTest` 按名称或样例坐标查询。
- `validate` 清理后返回 `{ ok: true, css, assets }`；`dispose` 释放自身预览。

样例不是应用实时截图，也不保证与上游全部场景或返回字段相同。它使用宿主语义 token、
`data-theme` 和 CSS 中第一个安全的 `data-plugin-theme` 选择器。状态支持 `hover`、
`focus`、`disabled`、`selected`；`interact` 只改变样例选中态，不触发应用操作。
尺寸限制为 240–2560 × 240–1600，默认 1280 × 800。

隐藏沙箱使用独立临时分区，不加载应用 preload、真实聊天、项目 DOM 或插件脚本，
禁止权限申请、弹窗、webview、远端请求和导航；Main 只注入宿主样例代码。
CSS 沿用清理器及 256 KiB 输入限制。只允许插件包内、私有数据目录内的 PNG/JPEG/GIF/WebP
快照或有效光栅 data URL，校验规范路径、文件身份、内容签名与 MIME。
已选文件登记不等于读取其像素的授权；预览不支持 SVG、字体和外部图片，
即使正式主题支持这些资源。最多 64 个图片引用、去重后共 4 MiB 光栅字节、8 MiB 展开 CSS。
全局最多 4 个所有者窗口，每个所有者串行执行且最多 4 个待处理任务；15 秒看门狗销毁
卡住的窗口，空闲 30 秒释放。取消和卸载使迟到结果失效。

## 主题试用

`pi.themes.trial?(localThemeId): Promise<{ confirmed: boolean }>` 和 `themes.trial`
需要 `ui.theme`，只接受自身已注册主题的局部 ID，不接受 `plugin:...` 完整 ID。
全应用一次只能试用一个，忙时返回 `{ confirmed: false }`。

试用只在内存切换 renderer、原生窗口和面板外观，不写 Host 设置。独立、禁脚本、
置顶沙箱确认窗不受候选主题 CSS 影响。加载和确认各限 15 秒；保留时重新核验所有者、
权限及主题，再经原有 `settings.set` 路径写入一次。已接受的写入不会因调用者随后卸载而取消。
恢复、超时、关闭、删除主题或卸载时读取 Host 最新已提交主题；读失败才使用开始时快照。
手动 `app.setTheme` 或设置页主题选择先取消并结束试用，再应用手动选择；
完整手动写入期间持有保护，防止保存途中开始新试用。面板嵌套试用只暂停本次调用剩余期限一次。

现有主题 ID、`upsert`、`setVariables`、声明资源、日夜模式和持久选择保持原义。
不改写或迁移 Winter Glass/Aurora。当前 Winter Glass 样式表引用 SVG 装饰，直接把完整
样式表送入预览会拒绝；调用者须明确提供仅含光栅资源或无资源的预览版本。
样例也不复刻全部场景选择器；限时试用使用未改写的已注册主题，检查真实应用外观。

## 局部截图

面板通道 `view.captureRegion({ x, y, width, height })` 返回
`{ dataUrl, width, height, source: "live" }`。严格四个安全整数字段，原点非负、尺寸为正，
拒绝额外字段。CSS 和缩放后的 DIP 矩形均限制边长 4096、面积 8,388,608；
越界或取整后为空则拒绝，PNG 最终按请求 CSS 尺寸返回。

仅已认证、可见的调用者顶层 frame 可截自身普通面板（`ui.panel`）或工作面板视图（`ui.view`）；
排除 widget 和侧栏页面。工作面板另需当前本地会话、正确 scope/entry 及激活范围。
页面必须仍在首次本地导航入口，仅允许惰性 `about:blank` / `about:srcdoc` 子 frame。
Main 提供 viewport，截图前后重新核验身份、可见性、导航和缩放。
不接收目标 ID、不截父窗口/屏幕、不落盘、不提供远端页或额外桌面权限。
每 sender 同时一项、启动间隔至少 250 ms，全局同时两项；过载直接拒绝，不排队。

截图超过 15 秒即拒绝回复。原生截图无法取消，因此并发名额保留至原生操作结束或
sender 销毁；所有者销毁只归还一次名额，迟到像素和错误均不再返回。
