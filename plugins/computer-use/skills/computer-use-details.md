---
name: computer-use-details
description: Detailed CUA reference for real UI condition waits, exact UIA values, crop coordinate mapping, key names and cancellation diagnostics. Load when these features are needed, not for ordinary search-and-click tasks.
---

# Computer Use details

Use after the core computer-use skill. These are optional observation and recovery features, not extra steps required for every task.

## Read-only condition waits

Use `get_app_state` with `wait_for`, optionally `wait_timeout_ms` (default 10000, max 30000) and `poll_interval_ms` (default 500, range 100–5000). Intermediate polls request fresh AX trees without screenshots; the final observation follows the requested image/tree flags. Waiting never clicks, pastes or performs foreground recovery.

Examples (tool arguments):

```json
{"app":"Feishu","include_screenshot":false,"wait_for":{"kind":"text_present","text":"操作确认"},"wait_timeout_ms":10000}
{"app":"Feishu","wait_for":{"kind":"text_absent","text":"正在解析数据"},"wait_timeout_ms":30000,"poll_interval_ms":1000}
{"app":"Notepad","include_screenshot":false,"wait_for":{"kind":"value_equals","name":"Document","role":"Edit","value":"expected text"}}
{"app":"ExampleApp","include_screenshot":false,"wait_for":{"kind":"value_changed","name":"Status","baseline":"Working"}}
```

Replace example names/roles with exact names/roles observed in the target tree. Text is a literal case-insensitive substring; value targets match name/role exactly ignoring case. `value` / `baseline` must be explicit (empty strings are allowed). Missing or ambiguous value targets do not match; incomplete/degraded trees cannot prove absence or value completion. AX-only: missing canvas text is not evidence that a record was removed.

Read `structuredContent.wait.status` and evidence. Timeout/error/cancellation is not success and never justifies re-pasting. A matched “parsing disappeared” predicate proves only that UI condition; inspect the resulting row before claiming successful bookkeeping. A matched delete-confirmation predicate does not authorize its confirmation.

Observations expose independent `image_version`, `tree_version`, capture timestamps and `observation_id`. `snapshot_id` is the driver's AX token, not a screenshot generation counter. Same snapshot ID can accompany newly captured pictures.

## Exact values and verified cancellation (0.2.21+)

`wait_for` checks values already exposed by AX; it cannot discover a value absent from the tree. Reasons `value_missing`, `target_missing`, `ambiguous_target` and `incomplete_tree` identify different limitations. Never probe guessed rounded amounts with repeated waits.

If an observed amount editor exposes an AutomationId but no value, request its native provider value:

```json
{"app":"Feishu","include_screenshot":false,"read_value":{"automation_id":"number-editor-input-fldLZZcp9p","role":"Edit"}}
```

Use the actual current identifier, not this historical example. `name` means UIA Name and `automation_id` means AutomationId; do not substitute a truncated displayed label. Inspect `structuredContent.read_value`: only `status=read`, a unique complete match and `source=uia_value_pattern` or `uia_text_pattern` provide a value. Empty string is a real value, not an absent field. No rounding or trimming is applied. `unavailable`/`error` provides no exact value; inspect a legitimate detail view or stop before deleting. This read does not make the AX tree actionable or prove a prior write succeeded. Screenshot and tree may both be disabled for a read-only request; the facade still captures a tree for verified target identity. On Chromium/Electron windows the reader first sends WM_GETOBJECT/OBJID_CLIENT to the render widget; check `diagnostics.uia_activation` — `sent` nudged the renderer, `root_only` only the root, `failed`/`no_chromium_renderer` means no nudge.

Windows unmodified arrows, Home/End/PageUp/PageDown/Tab/Return and Shift+Tab choose guarded native delivery before the only input attempt, preserving the selected control/caret. Do not treat native transport acceptance as movement or confirmation. macOS paths remain separate.

Escape classifies live editor/dropdown/menu evidence, including option search editors, and performs a bounded read-only post-check. Inspect `structuredContent.cancellation`: `still_present` means relevant evidence remains; `closed` requires a healthy complete after-tree with no relevant remaining editor/popup; partial absence or failed capture is `unverified`. `unverified` with `reason=resident_marker_persistent` means the remaining markers (e.g. a Feishu Bitable editor container) were already present across two ordinary observations, so they may be resident app chrome — confirm visually rather than assuming editing continues. Markers first seen during the action never get this downgrade. A disappearing popup may leave an underlying editor. No retry is automatic. If editing is not known to be over, do not right-click the text field expecting a record menu. Copy/Cut/Paste is an editing menu, not authorization to delete a record. `action_result.ui_change=changed|unchanged` with `tree_diff` evidence reflects a complete-tree signature comparison, not goal completion.

For a resized full image, map local image x/y by `screenshot_width/attached_width` and `screenshot_height/attached_height`. For a cropped detail, first scale to its source region dimensions then add the region origin. Prefer supported keyboard navigation over repeatedly guessing adjacent column coordinates.

## OS keys

This plugin’s HWND / SendInput / UIA-caret helpers are **Windows**. cua-driver keys work on macOS; do not send Windows-only keys there.

| Action | Windows | macOS |
|---|---|---|
| Save | `Control_L+s` | `Command+s` |
| Paste | `paste_text` (plugin sends Ctrl+V) | `paste_text` (plugin sends Command+v) |
| Context menu | `Menu` (VK_APPS). Not `Shift+F10` on Chromium/Feishu (browser 重新加载). Native Notepad/Explorer: `Menu` or `Shift+F10`. | No `Menu` / VK_APPS. `click` `mouse_button=right` (Control-click). |
| Confirm / cancel | `Return` / `Escape` | `Return` / `Escape` |
| Arrows | `Down` `Up` `Left` `Right` | same |
| Forward delete | `Delete` | `Delete` (Fn-Delete on compact keyboards). `Backspace` is still backspace. |

Do not send `Command+v` on Windows. Do not send `Control_L+v` or `Menu` as the Mac shortcut.


## Crops and observation limits

Use region_x/region_y/region_width/region_height together, in source screenshot coordinates. On action tools these require observe=true. Read the returned region_crop backend/error and mapping; a missing detail is not an empty UI region. A full overview may have a different scale from the detail image.

A query filters a valid cached tree without renumbering and omits surrounding context. Use refresh=true for current verification. include_screenshot=false avoids a grab; include_tree=false requests a fresh screenshot and invalidates earlier element indices. A UIA timeout can return one screenshot fallback with the tree error; do not repeatedly traverse the same stalled provider. WGC captures one HWND: use list_windows to discover a separate native dialog.

Never use a fabricated wait_for predicate as a sleep. Use a real observed condition and inspect wait.status; timeout is not success. A text_absent condition requires a complete tree, so a made-up absent string may time out on a partial tree rather than delay predictably.
