---
name: computer-use-custom-surfaces
description: CUA workflows for custom-drawn tables, Feishu/Bitable record editing, games and canvas input. Load for these surfaces, not for ordinary media playback or standard desktop controls.
---

# Custom desktop surfaces

Load the core computer-use skill first. For exact values or editor-cancellation diagnostics, load Skill with id cn.star.computer-use/computer-use-details when needed. For Office/WPS use office-desktop instead.

## Table and document navigation

Custom table and document surfaces: **keys after one selection**, not pixel hunting.

1. One screenshot to read the target. Do not open a record/details panel just to copy fields that are already visible.
2. Click once only if the grid/document is not focused. Then `press_key` arrows to the cell/row. No snapshot between arrows.
3. `Escape` requests leaving cell edit / dropdown; verify it closed. `Return` confirms. For unfamiliar context-menu keys, load computer-use-details. `Delete` **clears a cell** — it does not delete a record/row.
4. Do not click unlabeled toolbar Groups, `gallery-to-page`, AI builders, or “问问 AI”. Do not double-click a cell to “open” it (that starts edit).
5. Observe at dependent transitions: landing on the row, a delete confirmation dialog, or after paste. Inspect an unexpected result before continuing.

Office files (xlsx/docx/pptx and WPS equivalents): load `office-workflows` for formulas/styles/layout/acceptance (knowledge only) and `office-desktop` for this GUI. Prefer keys/Go To over pixels.

## Chromium / custom-drawn tables

Feishu sheets are one instance of this class (also Edge, Electron grids, some IDEA panes): cell text is usually missing from UIA.

- Read the screenshot (`include_tree=false` once you are in the table). Crop the body with `region_*` if the full window is too dense.
- “Last row” = footer record count **and** the data row above the empty “+” row when the scrollbar is at the bottom. Do not write until you can read the footer count.
- Write-back of a visible row: read the required fields from the grid. Do not open 查看详情 if they are already readable. Exit editing → select the authorized destination → `paste_text` TSV once. AI paste may parse asynchronously and auto-insert without a preview; wait for a known AX progress/dialog condition, then inspect the actual row. If a preview/confirmation appears, check scope and field mapping; submit only within the user's authorization. Never re-paste merely because progress stalls.
- Delete: identify and back up the complete target row first (do not guess truncated product names or rounded amounts). Exit editing, open the record menu via a shortcut proven for this application or right-click. Windows `Menu` is a candidate, not proof that the app supports record-menu navigation; `Shift+F10` opened the browser menu in our Feishu run. Check a highlight/focus/selection before Return; End/Down are not universal menu shortcuts. If one navigation probe has no effect, do not keep pressing keys: use a freshly identified actionable menu control, or one grounded pointer fallback. Confirm the dialog deletes exactly the authorized row. No blind Return, repeated Ctrl+Z or repeated clicks.
- Wrong-cell dropdown: `press_key` Escape before anything else.
- Do not click footer “条记录” / stats. Do not `shift+space` a record list unless the user asked to multi-select. Do not click `bitable-toolbar-gallery-to-page-btn` (AI page builder, not expand-record).
- `hit=none` describes lack of an AX hit, not a failed click; `path=win32-hwnd` describes transport, not menu focus. An unchanged picture does not distinguish unsupported navigation from wrong focus. Read the transport diagnostics before concluding.
- Screenshot-only observations still request new images. Do not diagnose a cache bug from an unchanged `snapshot_id`; use image versions/timestamps and actual pixels. Pure `Text` without an invoke action is not a proven actionable AX menu item. Menu End/Down support must be observed, not assumed.

## Games and AX-less windows

Game windows may expose only title-bar chrome (system menu, min/close buttons). If no gameplay control is exposed, use screenshots rather than inventing an element_index or read_value target. tree_actionable=false alone does not rule out an explicitly returned current actionable control; follow the core skill's snapshot rules. Escape's cancellation guard excludes title-bar System menu chrome from popup evidence.

- Identify the window by title via `list_windows` (works when JVM tooling like jcmd cannot see the process).
- Verify background input in the actual game; accepted transport alone does not prove gameplay or chat received it.
- Verify each blind step cheaply: pass `observe=true` plus `region_*` cropping only the strip that changes (a chat box is typically the bottom-left quarter), instead of reading full screenshots.
- Blind keys can land as game input (a missed chat-open key may open an inventory). Never batch unknown-state keys; verify the state-changing key with a cropped observation before typing payload text.
- Unverified `type_text` includes `structuredContent.focus_state` (GetGUIThreadInfo): `target_thread_focus=false` means the text went nowhere readable — re-target instead of retyping.
- Freshness: `image_version`/`image_captured_at` and `tree_version`/`tree_captured_at` are independent. When a channel was not refreshed, the response flags `tree_stale` / `image_stale` and the text says `tree_state=stale(earlier capture...)`; never treat a new screenshot as proof of a new tree.


## Native editor guards

Windows Menu/Escape checks current editor and popup evidence before native input. A healthy partial tree with a visible editor can authorize one Escape, but cannot prove editing ended or authorize Menu. Failed, cached, foreign or hidden evidence cannot authorize these guards. If Escape is unverified, inspect the resulting UI; a resident editor marker may remain even after editing ended. Do not infer cancellation from delivery alone.

After a disappearing popup, verify whether the underlying editor still has focus. Do not right-click an editing field expecting a record menu. Copy/Cut/Paste is an editing menu, not record-deletion authorization. If one verified navigation attempt has no effect, inspect once and choose an observed menu control or grounded pointer target; do not keep pressing guessed keys or undo unknown history.
