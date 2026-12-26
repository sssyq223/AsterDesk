# Winter Glass theme

## Scope

The optional `local.glass-themes` plugin contributes the dark `winter-night` theme through the existing `ui.theme` contract; the same plugin also contributes the light `aurora` theme (Aurora Scenic) from its own sheet. It does not alter host APIs, user data, defaults, or persisted settings on load.

## Existing selections

Glass Themes replaces the standalone Aurora Scenic and Winter Glass sources.
Preferences using `plugin:local.aurora-scenic:aurora` or
`plugin:local.winter-glass:winter-night` do not migrate automatically.
If the old provider is unavailable, the host uses the system palette.
Load Glass Themes in Extensions, then select the corresponding theme from
`local.glass-themes` in Settings → General → Appearance before removing
any separately installed old provider.

## Appearance

- Neutral night-black palette (near-black `#0a0a0b` base with faint gray mist, no blue wash) and a layered glass composer that mirrors the HTML prototype: translucent `rgb(20 20 22 / 24%)` tint, `backdrop-filter: blur(20px) saturate(125%)`, diagonal sheen, inset top/bottom highlights, two static corner frost artworks, and a brighter border on focus.
- The docked composer dock plate is transparent and the transcript reserves the dock band, so the app-shell snowfield remains visible and is blurred through the glass instead of sitting behind an opaque dock.
- Dense pointer-transparent snowfall behind shell content: 160 faint far dots and 90 brighter middle dots per 512px tile, plus 18 large dots and 12 six-arm crystals per 768px foreground tile. Seeded irregular positions avoid rows and grids. Depths travel vertically at 16, 40 and about 55px/s with independently phased lateral gusts and seamless repeat periods.
- Irregular snow drift across the composer's top edge: a multi-frequency crest (small rounded mounds, tapered at both ends), bright rim highlight, white crest fading into the pale-blue underside, a cool shadow drift, and a drop shadow. No string lights or warm bulbs above the composer.
- The ridge height is 9px plus 9px times the used context fraction (`--pi-context-used-ratio`), clamped to 9-18px. Missing readings and older hosts use 9px. Its base stays on the top edge without changing layout. Time alone never increases it. Local powder flakes (`winter-glass-drift-fall`, 6s linear) fall from the transcript into the drift, masked to fade in above and painted behind it so they land on the crest.
- Sidebar: a round snowball mark before the AsterDesk wordmark (`.sidebar-header > .brand::before`), plus a tinted pane only. The sidebar itself carries no `backdrop-filter`, because the host mounts fixed-position sidebar menus inside it and a filter would become their containing block; no snow cap overlays the header row.
- Title bars: light glass with a 10px blur. Conversation surface: moon halo at upper right only; no tree silhouettes in the background. Selected session rows get an ice-blue inset rail and frosted hover. Visible scrollbar thumbs use an ice gradient when the host reveals them.
- Assistant replies: a compact glass card that appears only once the turn has settled (`[data-turn-settled="true"]`), covering both the assistant-conversation bubble and the ordinary transcript's top-level `.assistant-turn-fragment`. Live streamed replies stay plain text, and process steps stay flat. Fenced code blocks use an ice-sheet glass with frost at the right edge.
- User bubbles reuse the composer glass recipe with no outline: `border: 0`, `backdrop-filter: blur(20px) saturate(125%)`, `rgb(20 20 22 / 38%)` tint, diagonal sheen, and inset top/bottom highlights. The inline edit state keeps the host's full-width transparent editor via `:not(:has(.message-edit))`.
- Reduced motion disables falling snow. The ridge still reflects usage without animation.
- Every style rule is scoped to `plugin:local.glass-themes:winter-night`; switching themes or disabling the plugin withdraws it.
- No remote assets, renderer script injection, separate effect switches, or persisted accumulation.

## E2E-GLASS-PROVIDERS

With each legacy preference and its old provider absent, confirm the system
palette appears. Enable Glass Themes, select the equivalent entry in Appearance
and restart. Confirm the active ID is
`plugin:local.glass-themes:aurora` or `plugin:local.glass-themes:winter-night`.
With a wallpaper active, check sidebar tint and composer decorations in both
themes. Disable the wallpaper and verify the normal theme background returns.

## E2E-WINTER-GLASS: local theme selection and withdrawal

1. Load the `plugins/glass-themes` folder through Extensions and grant only `ui.theme`.
2. Select Winter Glass in Appearance; confirm the dark palette, snowfall, snow drift, and glass composer with no warm lights above the input. The dock band must be transparent, the snowfield must be visible and blurred through the composer, both corner frosts and inset highlights must be present, and focusing the input must brighten its border. Snow must be irregular and visibly denser than the original two-gradient field; compare fine slow distant dots against larger faster foreground crystals. Observe an entire 64-second cycle for continuity.
3. Type a draft, open autocomplete/model menus, keyboard-focus controls, and resize to a narrow window. Decorations must not consume input, hide menus, or change composer geometry, and the transcript must end above the glass instead of scrolling underneath it.
4. Check unknown, 46% used and full windows: the ridge measures 9px, 13.14px and 18px. Confirm it shrinks on a lower reading after compaction and resets to 9px on an empty session. Switching the gauge to remaining must not invert the height. Confirm local flakes fall from the transcript into the drift and vanish behind the crest.
5. Confirm the decor on the real host DOM: snowball mark before the AsterDesk wordmark and a tinted sidebar with a clean header row, glass title bar, moon halo on the chat surface with no trees, ice-blue selected session row, plain glass assistant card on normal replies (process steps stay flat), ice-sheet code blocks, and the user bubble as borderless glass. Open a sidebar row context menu and sort popover; both must still position against the viewport. Open the inline message editor; it must stay full-width and transparent.
6. Enable reduced motion; confirm falling snow stops and the ridge still reflects the current reading.
7. Switch to a built-in theme, disable, and uninstall the plugin. Decorations and styles disappear; the draft remains intact.

Automated checks: manifest/devkit acceptance, actual stylesheet sanitization, scoped selectors, reduced-motion declaration, accumulation bounds, glass layer declarations, transparent dock band, corner frost gradients, snow drift profile, local flake overlay, decor selectors against real host class names, and the borderless user-bubble glass in `theme.test.mjs`. Real Desktop lifecycle/visual acceptance remains manual and was not run during initial delivery.

## Mobile companion

The local Winter Glass preset mirrors the night palette, moon halo,
three moving snow layers, frosted corners, glass messages and composer
crest. The crest grows from 9 to 18 CSS pixels with the used context
percentage. Reduced motion freezes the snow. The mobile client bundles
the artwork and never fetches plugin files at runtime.
The translucent mobile drawer shows the snowfield only. The mounted transcript and composer stay hidden outside chat.
