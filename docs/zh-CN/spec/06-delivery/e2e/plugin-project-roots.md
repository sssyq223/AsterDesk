# E2E-PLUGIN-project-roots：独立且归加载实例所有的项目目录

> **翻译说明：** 本页与 [英文源规格](/spec/06-delivery/e2e/plugin-project-roots) 同步；歧义以英文为准。

- **前提**：使用临时本地工作区 A/B、选择目录 C、隔离插件 fixture、真实插件 runtime
  和真实 utility-process fixture。仅替换外部 Host 状态和原生选择器边界；竞争使用可控
  Promise。不得使用真实 GUI、模型服务、用户 profile 或生产目录。普通
  `requestDirectory` 选择的 D 与 C 分开。
- **步骤**：
  1. 加载处于项目作用域内的插件，授予 `fs.read`/`fs.write`，两模式均声明
     `userSelected`。通过公开进程 API 各获取两次工作区 A 和目录 C，检查全部结果，
     使用专用临时子目录；重复释放一个 ID，再检查其他 ID。
  2. 取消一次选择，通过 `requestDirectory` 选择 D；确认项目根目录选择不改变 D，
     选择 D 不使 C 失效。验证普通范围内读写；拒绝将项目根目录 ID 用作拖放授权或
     根目录选择器。获取 256 个有效 ID 后拒绝下一次；释放一个后可重新获取且不影响其他授权。
  3. 切换 A → B → A，旧工作区 ID 持续失效；对仍获授权且处于当前作用域的调用者，
     选择器 ID 保持有效。删除/替换根目录，分别改变规范身份、类型、设备/inode/出生时间；
     拒绝链接、junction、重定向祖先及受保护根目录。平台专属变化使用可控身份 fixture，
     支持时覆盖真实文件系统替换。恢复原路径也不使已失效 ID 复活。
  4. 检查/释放未知和外部 ID，卸载重载所有者，再由其他插件和新加载实例尝试复用。
     覆盖禁用、崩溃、运行时替换清理。逐项移除权限及 `userSelected` 策略，覆盖作用域外
     激活、选中会话/工作区不一致、调用工具会话不匹配、缺失及远程工作区。
     提交无效 kind、缺失/空 ID、获取时带 ID，以及路径/会话/插件 ID 和多余字段；
     尝试通过面板桥调用保留 API。
  5. 暂停选择器/身份检查，在恢复前释放、撤权、更改项目作用域、切换 A → B → A 或
     卸载重载。迟到完成不得泄露路径或建立/复活授权。确定性关闭进程 fixture 及临时资源。
- **预期**：每次获取产生独立不透明 UUID；有效检查只返回原始二元组。
  缺失/过期/未知/外部检查、幂等释放及取消均返回 `null`；参数、权限或作用域错误拒绝。
  无可用工作区的获取以 `NOT_FOUND` 拒绝。所有权、身份、上限和代次跨真实进程边界成立，
  普通文件系统范围与选择器根目录不变，不持久化任何授权。
- **关联规格**：[项目根目录](../../07-plugins/plugin-project-roots.md)、
  [插件安全](../../07-plugins/04-plugin-security.md)、[权限](../../07-plugins/13-plugin-permissions-matrix.md)。
- **验收**：G（增量插件 API）、Security（宿主所有的身份及撤销）、Quality（生命周期、取消、兼容）。
- **里程碑**：MVP 后插件维护。
- **状态**：必需的契约及 runtime/utility-process 验收场景；文档本身不表示自动化或 GUI E2E 已通过。

## 自动化入口

从请求工作树根目录运行：

```sh
node --test apps/desktop/test/plugin-project-roots.test.mjs
node scripts/e2e-plugin-project-roots.mjs
```

Node 测试通过受控 Promise 覆盖 runtime 准入、目录身份变化、有界所有权、
实时可见会话选择、文件系统/选择器取消及生命周期竞态。
Electron fixture 覆盖公开插件工具 API、真实 utility-process 消息、专用子目录的
进程本地存储、旧文件系统兼容、工作区切换、身份替换、释放、重载和撤权。
它使用临时 profile 和选择器 fixture，不连接用户正在运行的桌面端。
两个命令都不替代最终集成提交的验证。
