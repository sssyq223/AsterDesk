# Winter Glass (`local.winter-glass`)

A data-only winter-night theme for AsterDesk: layered dark glass composer, dense irregular three-depth CSS snowfall with different sizes, opacities, speeds and lateral gusts, six-point snowflake crystals, and an irregular snow drift across the composer's top edge with powder flakes settling into it. The composer uses the same glass recipe as the HTML prototype: a translucent tinted pane, 20px backdrop blur with 125% saturation, diagonal sheen, static corner frost, inset top/bottom light, and a brighter border on focus. The docked dock plate is made transparent and the transcript reserves its band, so the snowfield stays visible and blurred behind the composer. The ridge grows upward from 9px to 18px with the fraction of context in use, not elapsed time. Reduced motion stops the falling flakes without hiding the current level.

## Decor

- Sidebar: a round snowball mark before the AsterDesk wordmark (`.sidebar-header > .brand::before`), plus a tinted pane only. No `backdrop-filter` on `.sidebar` itself, because the host mounts fixed-position sidebar menus inside it and a filter would become their containing block; no snow cap over the header row.
- Title bars: light glass with a 10px blur so the snowfield reads behind the toolbar.
- Conversation surface: moon halo at upper right; no tree silhouettes in the background.
- Session rows: ice-blue inset rail and frosted hover on `.thread-item.active`.
- Scrollbars: ice gradient on visible scrollbar thumbs when the host reveals them (the transcript scrollbar itself is hidden by the host).
- Assistant replies: compact glass card shown only after the turn settles (`[data-turn-settled="true"]`). Covers both the assistant-conversation bubble and the ordinary transcript's top-level `.assistant-turn-fragment`; live streamed replies stay plain text and process steps stay flat.
- Fenced code blocks: ice-sheet glass with frost creeping in from the right edge.
- User bubbles: the same glass recipe as the composer with no outline (`border: 0`, `blur(20px) saturate(125%)`, `rgb(20 20 22 / 38%)`, diagonal sheen, inset highlights). The inline edit state keeps the host's full-width transparent editor.

## Load and select

1. In Settings → Extensions, choose **Load local/development plugin** and select this folder.
2. In Settings → General → Appearance → Theme, choose **Winter Glass**.
3. Switch themes or disable the plugin to withdraw all scoped styles.

No live application settings are changed by creating this directory. No network, tools, commands, or permissions beyond `ui.theme` are used.

## Differences from the HTML demo

The host theme contribution supports CSS, not arbitrary scripts in its renderer. Snowfall, corner frost, and accumulation therefore use CSS and inline SVG data URIs, not the demo's Canvas simulation. There are no separate snow/glass/light toggles. The CSS reads the composer variable `--pi-context-used-ratio`. A confirmed drop after compaction shrinks the ridge. Older hosts and sessions without a reading show 9px. The theme stores nothing. Visual effects must not obscure input, autocomplete, menus, or keyboard focus.

## Validation

From the repository root, after building plugin-sdk and plugin-devkit:

- `node --test plugins/winter-glass-theme/theme.test.mjs`
- `node packages/plugin-devkit/dist/cli.js check plugins/winter-glass-theme`
- `node packages/plugin-devkit/dist/cli.js pack plugins/winter-glass-theme --out plugins/winter-glass-theme/dist`

The browser test uses Edge on Windows or `ASTERDESK_TEST_BROWSER` and measures the ridge after usage changes. Tests check the manifest, permission set, actual stylesheet sanitizer, scoping, motion declarations, glass layers, transparent dock band, corner frost artwork, snow drift profile, local flake overlay, decor selectors against the real host class names, and the user-bubble glass. They do not replace real Desktop visual acceptance.

## 1.0.0

Initial standalone theme contribution. No host implementation or public contracts are changed.
