# E2E-PLUGIN-editing-surfaces：编辑界面验收

> **翻译说明：** 本页与 [英文源规格](/spec/06-delivery/e2e/plugin-editing-surfaces) 同步；歧义以英文为准。

使用临时插件、隔离 Electron userData、合成 CSS/图片，不使用生产 Host、数据库、模型、
用户 profile 或正在运行的桌面。需要已安装 Electron，不隐式下载。
以下定义验收要求，不代表已经全部执行；英文详细命令见
[对应场景](../../../../spec/06-delivery/e2e/plugin-editing-surfaces.md)。

1. 从贡献/侧栏正常入口打开普通面板与显式 focus 编辑器，保留输入和 document nonce；
   切换 focus/split/edit/trial/exit、标签和会话，临时宽度不写用户停靠偏好。
2. 可信 click/key 同步调用脱离/回停靠，document、sender、partition 与未保存输入不变。
   普通 DOM webview 拒绝放置而非重载。每插件至多一个脱离窗，关闭不抢其他 dock owner；
   上下文移除、卸载、崩溃与主窗口销毁清理资源。
3. 通过 `view.captureRegion` 截已知色块，验证缩放后 CSS 尺寸及像素。
   拒绝非法/超限矩形、子 frame、widget、旧入口、隐藏、上下文变化、撤权和超额并发，
   包括 capture await 期间变化，不泄漏父窗口像素。原生截图卡住 15 秒后拒绝回复，
   但名额保持至原生结束或 sender 销毁。销毁两个卡住的所有者后新截图可用；
   迟到结果不泄漏像素，也不重复归还名额。
4. 面板和 child API 调用 `themes.preview`，覆盖 scoped CSS、变量及包内光栅资源，
   渲染、查询组件、hitTest、dispose；输出 PNG，不加载应用 preload、真实 DOM 或远端请求。
   拒绝越根和非光栅资源，覆盖队列/期限/卸载与迟到结果。
5. 本地注册主题后 `themes.trial` 只改内存外观；保留写一次，恢复/期限/关闭回最新已提交偏好。
   Settings 与 `app.setTheme` 手动选择优先。保留前撤权/卸载不写；已接受写入继续完成并独占槽位。
   取消独立预览不关闭同插件另一试用；嵌套面板调用只暂停自身试用占用的剩余期限。

## 自动化入口与边界

- `node scripts/e2e-plugin-editing.mjs`：真实 Electron 隐藏窗口预览、原生 surface 跨窗与截图。
  不等于 AppShell、可信手势 IPC、独立窗 chrome 或真实主题视觉验收。
- `plugin-panel-capture`、`plugin-view-layout`、`plugin-view-lifecycle`、
  `plugin-view-layout-renderer`、`plugin-theme-api`、`plugin-theme-services`、
  `settings-theme-trial` 定点 Node 测试覆盖服务/组件与边界，Electron/Host 为外部替代边界。
- SDK `src/view-editing.test.ts` 覆盖旧 manifest 和新字段校验。

Winter Glass/Aurora 文件和已存 ID 不改。真实桌面另验日夜模式、声明资源、
`variablesCss`、`windowBackground`、弹层和保留/恢复；合成场景不能代表全部真实选择器。
合入前记录实际 candidate/base 提交与执行的检查，未跑项须明确。
