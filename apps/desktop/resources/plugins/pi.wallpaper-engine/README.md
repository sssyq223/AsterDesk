# Wallpaper Engine plugin

This is an AsterDesk plugin. The plugin owns Steam/Workshop discovery and registers an allowlisted catalog through the host's `ui.wallpaper` capability. The host owns the renderer-facing background surface and the `asterdesk-wallpaper://` resource scheme.

## Types and delivery stages

The catalog has four canonical categories: `scene`, `video`, `image`, and
`web`. The selector exposes All plus one filter for each category and reports
the item count for every filter.

Support is delivered in three explicit stages:

1. Catalog: all four categories are discovered, typed, filtered, and previewed.
2. Native playback: `image` is displayed by an image surface and `video` by a
   muted, looping video surface with HTTP byte-range delivery.
3. Interactive runtime: `scene` uses the bundled WebWallGL renderer. `web`
   still requires its dedicated sandboxed content renderer and is not enabled
   as a live background yet.

The current implementation completes stages 1 and 2 plus live `scene`
rendering with WebWallGL 2.1. A low-resolution Workshop preview is shown only while WebWallGL is
starting; it is never retained as the final full-window scene background.

The host offers four display modes, following the same trade-off exposed by
DSH/WebWallGL: `contain` (complete frame, proportional, letterboxed), `cover`
(proportional fill with edge cropping), `center` (native pixels centered), and
`stretch` (full frame with possible distortion). `contain` is the safe default.
No static-image layout can simultaneously fill a differently shaped window,
show every source pixel, and preserve aspect ratio. Live `scene` rendering uses
the stage-3 WebWallGL camera/projection path instead of stretching its preview.

Users can choose a folder in the Wallpaper Engine panel. Prefer the Steam library root (for example `D:\\Steam`); the plugin reads `steamapps\\libraryfolders.vdf` and scans all libraries. The Wallpaper Engine installation folder (`steamapps\\common\\wallpaper_engine`) and a direct Workshop content folder (`steamapps\\workshop\\content\\431960`) are also accepted. The selected path is stored in plugin settings and can be changed or refreshed later.

The panel also imports local wallpapers: Upload image accepts PNG, JPEG, WebP, GIF, and BMP files, and Import image folder scans a chosen folder (up to four levels, 500 files). Imported copies are stored under the plugin data directory as imported/steamapps/workshop/content/431960/import-<hash>, which keeps the host's Workshop-root validation intact without changing host code. Uploaded images are selected immediately; folder imports are added to the same catalog for selection. Imported entries persist across restarts and are rescanned alongside the Steam Workshop library.

Catalog previews prefer the image path declared by `project.json` and support
PNG, JPEG, WebP, GIF, and BMP with case-insensitive top-level fallback names.

The host validates that every registered root is under `steamapps/workshop/content/431960/<id>` and that every asset is an existing regular file inside that root. Plugin code has no direct AsterDesk IPC or arbitrary filesystem API.

## Local verification

1. Run AsterDesk from this worktree.
2. Ensure Steam has Wallpaper Engine installed and Workshop content downloaded.
3. Open the Wallpaper Engine panel or use the command palette command `Wallpaper Engine: Choose wallpaper`.
4. Confirm the category counts and static/animated previews load, then select
   an image/video or scene and confirm it appears in the application background.
   A scene must replace its temporary preview after WebWallGL produces a frame.
   Seek or wait through a video loop to confirm byte-range playback. Closing or
   disabling the plugin clears its catalog; closing AsterDesk disposes the host
   service.

The bundled DSH/WebWallGL code is MIT-licensed and retains its notice. Web
wallpaper execution and broader scene compatibility remain follow-up work.

The panel stores the last chosen Workshop ID in plugin settings. Reloading or rescanning restores it when available. Missing items fall back without replacing the saved preference.

Select Wallpaper Glass under Personalization to use the optional dark theme. With an active wallpaper open the Wallpaper Glass controls in the wallpaper panel. Sidebar and composer each have transparency (0-100%) and blur (0-30px). Changes apply live and persist; reset restores 76% transparency and 0px blur. Switching themes removes the overrides. No other theme plugin is required.
