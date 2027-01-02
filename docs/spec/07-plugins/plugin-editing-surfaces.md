# Plugin editing surfaces

This contract supplements the manifest, panel bridge, theme API and permissions
matrix. See [the decision](../../adr/plugin-editing-surfaces.md).

## Editor contribution and placement

Work-panel contributions optionally declare `layout: "focus" | "wideSplit" |
"split"` and `sidebarEntry: boolean`; sidebar contributions may declare
`dockTarget` naming another valid local view ID. An available same-plugin
work-panel target opens in the dock; an unavailable target uses its ordinary
sidebar page. `sidebarEntry` opens the same work-panel document, not a second
standalone page. This is navigation reuse, not the upstream global paired-entry
shared-document/paired-close protocol.

`focus` hides the sidebar and maximizes the work panel. `wideSplit` hides the
sidebar and spends the available panel width while retaining the minimum chat
width. `split` preserves the user's split preference. Only a current visible
focus editor in an active local session may call `view.setLayout` with
`{ mode: "focus" | "split" | "exit" | "trial" }` or
`{ mode: "edit", width?: number }`. Width must be finite and positive and is
allowed only for edit. `edit`, `exit` and `trial` return to split presentation;
edit may override its width. Overrides are transient and reset on tab/session
departure, never changing saved sidebar/dock preferences.

`view.setPlacement({ placement: "docked" | "detached" })` additionally requires
live `ui.panel` and a trusted user gesture: invoke synchronously from a click or
key handler before any await. The legacy synchronous bridge is rejected. Newly
created explicit focus editors opt into native surfaces; ordinary contributions
and browser panes retain their existing webview default. Only the native editor
supports detach/dock without reloading, preserving document, sender, partition
and in-page edits. Each plugin has at most one detached view. Such views are
excluded from ordinary LRU eviction; closing their window docks only when their
original selection still owns the dock, otherwise keeps the document hidden.
Context removal, unload, crash and owner-window teardown clean up both resources.
`view:placement` reports `{ placement }`. Main derives sender identity, current
scope, active local session, live grants and entry; caller-supplied identity or
gesture fields in the payload grant nothing. Blocking-overlay hiding remains in
force for docked native surfaces.

## Theme preview

`pi.themes.preview?(input): Promise<Record<string, unknown>>` and panel channel
`themes.preview` require a live `ui.theme` grant. Input fields are `action`,
`css?`, `base?: "dark" | "light"`, `scene?`, `width?`, `height?`, `component?`,
`states?: string[]`, `x?`, and `y?`. Actions:

- `capabilities`: discover supported scenes, states and limits; `liveCanvas` is
  false. Version 1 scenes are `shell`, `chat`, `settings`, and `components`.
- `render` and `interact`: return synthetic component metadata plus `image`
  (PNG data URL), `width`, and `height`.
- `components`: return the visible synthetic component catalog.
- `inspect` / `hitTest`: inspect a named component or fixture-relative point.
- `validate`: return `{ ok: true, css, assets }` after sanitation.
- `dispose`: release this owner's preview, returning `{ ok: true }`.

These are deliberately small fixtures, not a screenshot of the application or a
promise of upstream scene/result equivalence. They use host semantic token names,
`data-theme`, and the first safe scoped `data-plugin-theme` selector in the CSS.
States are `hover`, `focus`, `disabled`, and `selected`. `interact` changes fixture
selection only; it does not invoke application actions. Dimensions are clamped to
240–2560 by 240–1600, defaulting to 1280 by 800.

A hidden sandboxed window loads no app preload, user conversation, project DOM,
or plugin script. A private ephemeral partition denies permissions, popups,
webviews, remote requests, and navigation. Main injects only its fixture code.
CSS uses the existing sanitizer and 256 KiB input limit. Raster snapshots
(PNG/JPEG/GIF/WebP) may come only from the owner's package/private data, or valid
raster data URLs. Paths are canonicalized and bytes/signatures checked. A picked
file registry entry is not pixel-read authority. SVG, fonts and external images
are not supported by preview, even when a live theme supports them. At most 64
image references, 4 MiB total unique raster bytes, and 8 MiB expanded CSS are
accepted. Four owner windows globally and four pending jobs per owner bound work;
each owner is serialized. A 15-second watchdog destroys a stuck surface, 30-second
idle cleanup releases it, and unload/cancellation invalidates pending replies.

## Theme trial

`pi.themes.trial?(localThemeId): Promise<{ confirmed: boolean }>` and channel
`themes.trial` require `ui.theme` and a currently registered theme belonging to
the caller. Pass a local ID, not a `plugin:...` full ID. One trial occupies the
app-wide slot; a busy request returns `{ confirmed: false }`.

The theme is applied in memory, including renderer and native/panel appearance,
without changing Host settings. A separate scriptless, sandboxed, always-on-top
Keep/Revert window stays independent of the candidate CSS. Window loading and
confirmation each have a 15-second deadline. Keep rechecks owner/grant/theme
availability and commits through the existing `settings.set` path once. An
accepted write is allowed to settle even if the caller subsequently unloads.
Revert, expiry, close, removal or unload restores the latest Host-committed
preference; the starting snapshot is used only if the Host read fails. A manual
`app.setTheme` or Settings theme selection cancels and settles the trial before
applying its own preference. The complete manual write holds the preference-change
guard, preventing a new trial from entering during persistence. Nested panel
trials suspend only their own remaining call deadline once.

Existing IDs, runtime `upsert`, `setVariables`, declarative assets, automatic
light/dark resolution and persistent preferences keep their existing meaning.
No Winter Glass/Aurora theme is rewritten or migrated. The current Winter Glass
sheet references SVG artwork, so sending that complete sheet to preview rejects;
the caller must explicitly provide a raster-only or asset-free preview variant.
The fixture also omits scenic selectors. Trial uses the unchanged registered
theme and is the actual application appearance check.

## Local region capture

Panel channel `view.captureRegion({ x, y, width, height })` returns
`{ dataUrl, width, height, source: "live" }`. All four fields are safe integers,
origins are nonnegative and dimensions positive. Extra fields are rejected. Each
edge is at most 4096 and area at most 8,388,608 pixels, both before and after
CSS-to-DIP zoom conversion. Rounded-empty or out-of-viewport regions reject.
The PNG is resized to the requested CSS dimensions.

Only the authenticated visible calling top frame may capture its own ordinary
panel (`ui.panel`) or current work panel view (`ui.view`). Widgets/sidebar pages
are excluded; a work panel view additionally needs the current local session,
current scope, entry and active plugin. The page must remain at its first local
navigation entry; only inert `about:blank`/`about:srcdoc` child frames are allowed.
Main supplies the viewport and rechecks owner, visibility, navigation and zoom
after capture. No screen/parent-window fallback, target ID, filesystem output,
remote page or new desktop permission is introduced. Each sender allows one
in-flight operation with a 250 ms start interval; globally at most two execute.
Overload rejects rather than queues.

A 15-second deadline rejects a stalled capture reply. Because native capture is
not cancellable, its concurrency permit remains held until native settlement or
sender destruction. Destroyed owners release their permit exactly once; late
pixels and failures are discarded.
