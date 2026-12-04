# Aurora Scenic (`local.aurora-scenic`)

浅色玻璃质感的主题：纯 CSS 极光渐变铺满整窗，侧栏、对话区、composer 与设置页改成半透明玻璃，背景层带一层固定 6px 的高斯模糊（`--nexus-backdrop-blur`，可在主题变量里覆盖 0–20）。

## 文件

| 路径 | 作用 |
| --- | --- |
| `manifest.json` | 声明一个 theme（`aurora`），纯 `contributes.themes` 贡献 |
| `themes/aurora.css` | 主题样式表，全部规则 scope 到 `:root[data-plugin-theme="plugin:local.aurora-scenic:aurora"]` |
| `main.js` | 空的生命周期模块，`manifest.main` 要求存在 |

## 安装与启停

1. Settings → Extensions → 溢出菜单 **加载本地插件**，选这个目录（或安装 `dist/*.piplug`）。
2. Settings → General → Appearance → **Theme**，下拉里会出现 **彩虹极光**（标注来自插件），选中即生效。
3. 停用：在 Appearance 里切回 System / Light / Dark，或直接在插件页禁用该插件；注入的 `<style id="pi-plugin-theme">` 会被移除。

## 为什么没有 scenic 预览卡片和模糊滑杆

`contributes.scenicThemes` 要求 `previewAsset` 命中 `contributes.themes[].assets`，而当前 host-core 的 Rust 校验器（`crates/host-core/src/plugins/validation.rs:361-371`）只接受**绝对路径**资产，包内相对路径（`themes/x.jpg`）会被 `PLUGIN_INVALID: ... must be an absolute image or font path` 拒绝。这与 ADR 0288 以及 TS 侧 `resolveThemeAssets` 已支持包内相对路径的实现不一致。因此这里只保留纯 CSS 主题，不声明任何 tile 资产，保证 `.piplug` 可移植、任何机器都能装。

## 实现要点

- 背景是**纯 CSS 渐变栈**，没有位图与网络请求，随窗口尺寸自适应；模糊由 `filter: blur(var(--nexus-backdrop-blur, 6px))` 一次性完成，不做逐帧 `backdrop-filter`，也没有多层全屏 `background-position` 动画。
- 流动感来自 `.app-shell::after` 的三层 radial-gradient，只跑一个 `transform` 动画（合成器友好），`prefers-reduced-motion: reduce` 下整体关闭。
- `.app-shell` 已经是 `isolation: isolate`，两个伪元素用 `z-index: -2 / -1` 留在内容之后，不会盖住文字。
- 模糊会把边缘的颜色向内吸，所以背景层按 `calc(var(--nexus-backdrop-blur, 6px) * -2)` 向外扩。

## 未覆盖

- 会话气泡、工具卡片等深层组件的背景仍走 `--ds-bg-*` token，未逐一覆写；如果某个组件自带硬编码底色，它在极光背景上会显得偏实。
- 未在真实桌面上跑 E2E；本地校验只跑了 devkit 的 `check` / `pack`。
