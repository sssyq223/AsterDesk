# Glass Themes (`local.glass-themes`)

One data-only plugin that contributes two glass themes through `contributes.themes`:

| Theme id | Label | Base | Sheet |
| --- | --- | --- | --- |
| `aurora` | 彩虹极光 | `light` | `themes/aurora.css` |
| `winter-night` | Winter Glass | `dark` | `themes/winter-night.css` |

Every rule in `themes/aurora.css` is scoped to
`:root[data-plugin-theme="plugin:local.glass-themes:aurora"]`, and every rule in
`themes/winter-night.css` to `:root[data-plugin-theme="plugin:local.glass-themes:winter-night"]`.
Switching themes or disabling the plugin withdraws the injected sheet. The
plugin requests only `ui.theme` and registers no commands, tools, services, or
bus routes; `main.js` is an empty lifecycle module because `manifest.main` is
required.

## Files

| Path | Purpose |
| --- | --- |
| `manifest.json` | Declares both themes (`aurora`, `winter-night`), pure `contributes.themes` |
| `themes/aurora.css` | Aurora Scenic stylesheet |
| `themes/winter-night.css` | Winter Glass stylesheet |
| `assets/*.svg` | Artwork for `winter-night`, declared in `contributes.themes[].assets` |
| `main.js` | Empty lifecycle module |
| `theme.test.mjs` | Manifest, sanitizer, scope, and browser checks |

## Load and select

1. Settings → Extensions → **Load local plugin**, select this folder (or install `dist/*.piplug`).
2. Settings → General → Appearance → Theme: **彩虹极光** and **Winter Glass** both appear, labeled as coming from this plugin.
3. Switch to System / Light / Dark or disable the plugin to withdraw all scoped styles.

## Aurora Scenic (`aurora`)

浅色玻璃质感的主题：纯 CSS 极光渐变铺满整窗，侧栏、对话区、composer 与设置页改成半透明玻璃，背景层带一层固定 6px 的高斯模糊（`--nexus-backdrop-blur`，可在主题变量里覆盖 0–20）。

- 背景是**纯 CSS 渐变栈**，没有位图与网络请求，随窗口尺寸自适应；模糊由 `filter: blur(var(--nexus-backdrop-blur, 6px))` 一次性完成，不做逐帧 `backdrop-filter`，也没有多层全屏 `background-position` 动画。
- 流动感来自 `.app-shell::after` 的三层 radial-gradient，只跑一个 `transform` 动画（合成器友好），`prefers-reduced-motion: reduce` 下整体关闭。
- `.app-shell` 已经是 `isolation: isolate`，两个伪元素用 `z-index: -2 / -1` 留在内容之后，不会盖住文字。
- 模糊会把边缘的颜色向内吸，所以背景层按 `calc(var(--nexus-backdrop-blur, 6px) * -2)` 向外扩。
- 为什么没有 scenic 预览卡片和模糊滑杆：`contributes.scenicThemes` 要求 `previewAsset` 命中 `contributes.themes[].assets`，而当前 host-core 的 Rust 校验器（`crates/host-core/src/plugins/validation.rs`）只接受**绝对路径**资产，包内相对路径会被拒绝。因此这里只保留纯 CSS 主题，不声明任何 tile 资产，保证 `.piplug` 可移植、任何机器都能装。
- 未覆盖：会话气泡、工具卡片等深层组件的背景仍走 `--ds-bg-*` token，未逐一覆写；如果某个组件自带硬编码底色，它在极光背景上会显得偏实。

## Winter Glass (`winter-night`)

A data-only winter-night theme for AsterDesk: layered dark glass composer, dense irregular three-depth CSS snowfall with different sizes, opacities, speeds and lateral gusts, six-point snowflake crystals, and an irregular snow drift across the composer's top edge with powder flakes settling into it. Every piece of artwork (snow fields, frost corners, snowbank, drifting flakes, Santa hat, string lights, village scene) lives as an SVG under `assets/` and is listed in the `winter-night` theme's `assets` array; the sheet references each one as `url("assets/<name>.svg")`, which the host resolves to a `plugin-asset://local.glass-themes/assets/<name>.svg` URL at load time. Keeping the drawings out of the sheet is what lets the theme stay small and lets the host sanitizer pass without `data:` payloads. The composer is clear glass, not frosted: a neutral 26% dark tint (rgb(20 20 22)) with only a 1px blur and 130% saturation, so the snowfield stays legible through the pane. A 7% white sheen runs down the diagonal, static corner frost stays at the two corners, and a bottom-centre specular pool (`radial-gradient(ellipse 58% 34% at 50% 100%, white/22%)`) lifts the lower edge like liquid glass. The pane is edged by a 1px white/30% rim with inset 1px white/22% top light, a 1px white/8% inner ring, a white/16% bottom line and a short white/26% bottom bloom, brightening on focus. Every tint and glow is neutral grey; earlier ice-blue values were removed because they read as a blue cast over the snow. Anything above a few pixels of blur turns the pane into frosted plastic and hides the snow behind it. The docked dock plate is made transparent and the transcript reserves its band, so the snowfield stays visible and blurred behind the composer. The ridge grows upward from 9px to 18px with the fraction of context in use, not elapsed time. Reduced motion stops the falling flakes without hiding the current level.

### Decor

- Sidebar: a Santa hat mark before the AsterDesk wordmark (`.sidebar-header > .brand::before`, tilted -9deg) and a string-light garland hanging from the header's lower edge across the whole sidebar (`.sidebar-header::after`, `256px` tile, `height: 37px`). Both inline-SVG artworks are lifted from the reference site's `.winter-mark:after` and `.winter-shell .sidebar-header:after` tiles. The header reserves a 28px bottom margin so bulbs hang in their own band above the first action row. The village scene from the reference site's WinterScene banner (snowman, chalet, lit tree, gifts) spans the full sidebar width above the footer row (`.sidebar-footer::before`, 3:2, right edge flush with the sidebar hairline, scales as the sidebar is resized, dimmed to 0.9, horizontal edge mask plus a bottom fade into the dark pane, pointer-transparent). `.sidebar-body` reserves the scene's footprint as bottom margin so list rows end above it; footer hover/active rows get a dark backing over the artwork. A tinted pane only on `.sidebar`. No `backdrop-filter` on `.sidebar` itself, because the host mounts fixed-position sidebar menus inside it and a filter would become their containing block; no snow cap over the header row.
- Title bars: light glass with a 10px blur so the snowfield reads behind the toolbar. The window-control band (`.app-shell > .window-controls`) uses the same glass instead of the host's opaque window-control plate, so minimize/maximize/close no longer sit on a black block.
- Collapsed topbar: `.conversation-topbar.ct-collapsed .ct-left` keeps `anchor(--main-pane-end left, 0px)` with a 0px fallback, so the sidebar toggle stays on the pane edge when the right work panel opens and the anchor reference is rejected.
- Conversation surface: moon halo at upper right; no tree silhouettes in the background.
- Session rows: ice-blue inset rail and frosted hover on `.thread-item.active`.
- Scrollbars: ice gradient on visible scrollbar thumbs when the host reveals them (the transcript scrollbar itself is hidden by the host).
- Assistant replies: compact glass card shown only after the turn settles (`[data-turn-settled="true"]`). Covers both the assistant-conversation bubble and the ordinary transcript's top-level `.assistant-turn-fragment`; live streamed replies stay plain text and process steps stay flat.
- Fenced code blocks: ice-sheet glass with frost creeping in from the right edge.
- User bubbles: the same glass recipe as the composer with no outline (`border: 0`, `blur(20px) saturate(125%)`, `rgb(20 20 22 / 38%)`, diagonal sheen, inset highlights). The inline edit state keeps the host's full-width transparent editor.

### Differences from the HTML demo

The host theme contribution supports CSS, not arbitrary scripts in its renderer. Snowfall, corner frost, and accumulation therefore use CSS and inline SVG data URIs, not the demo's Canvas simulation. There are no separate snow/glass/light toggles. The CSS reads the composer variable `--pi-context-used-ratio`. A confirmed drop after compaction shrinks the ridge. Older hosts and sessions without a reading show 9px. The theme stores nothing. Visual effects must not obscure input, autocomplete, menus, or keyboard focus.

## Validation

From the repository root, after building plugin-sdk and plugin-devkit:

- `node --test plugins/glass-themes/theme.test.mjs`
- `node packages/plugin-devkit/dist/cli.js check plugins/glass-themes`
- `node packages/plugin-devkit/dist/cli.js pack plugins/glass-themes --out plugins/glass-themes/dist`

The browser test uses Edge on Windows or `ASTERDESK_TEST_BROWSER` and measures the ridge after usage changes. Tests check the manifest, permission set, actual stylesheet sanitizer, scoping, motion declarations, glass layers, transparent dock band, corner frost artwork, snow drift profile, local flake overlay, decor selectors against the real host class names, and the user-bubble glass. They do not replace real Desktop visual acceptance.

## 1.0.0

Merged `local.aurora-scenic` and `local.winter-glass` into one plugin. Both theme sheets keep their original CSS; only the plugin id in the theme scope changes (`plugin:local.glass-themes:<themeId>`). Selecting a previously saved old theme id falls back to the default theme once.
