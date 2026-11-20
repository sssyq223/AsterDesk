# Computer Use window capture

Scope: the bundled `plugins/computer-use` plugin. This changes neither the
host process architecture nor the plugin permission/target-denylist contract.

## Interactive preparation

For an interactive task, `get_app_state(activate=true)` resolves the permitted
HWND/PID, preserves an already-active owned popup, otherwise asks the driver to
restore/activate once, verifies foreground ownership, and then observes. The
default remains false so covered-window observations do not raise the target.
Activation cannot combine with read-only `wait_for` or `read_value`. A refused
activation reports `foreground_unavailable` and does not continue to capture or
input. Stop/session replacement during activation prevents dependent work.

Windows paste checks foreground before modifying the clipboard. When a focus
probe establishes that the target is not foreground, use the same verified
driver preparation before the single native key batch. The key helper still
rechecks foreground/focus immediately before sending. Owned popup focus is
preserved. Failure is never an invitation to replay input blindly.

For supported editing chords without an explicit element target, a verified
foreground window uses the existing native key helper when delivery mode is
omitted. Explicit foreground delivery prepares and verifies that same target
before using the helper; explicit background delivery retains the driver route.
This applies to ordinary editors as well as Office, without relying on a title
or app-name heuristic. Preserve the current editor/owned popup focus and never
search for an arbitrary Edit before these native keys. The helper rechecks
HWND/PID/focus and held modifiers; a refusal or partial send is not retried.
Escape/menu cancellation guards and unsupported chord handling remain intact.

Installed-app discovery retains policy-filtered launch identities. A unique
exact display-name match reuses its discovered path, while an explicit path
takes precedence. Packaged `shell:AppsFolder` identities use the driver's
`aumid` activation path to obtain a real process/window identity rather than a
ShellExecute pid of zero. Returned windows bind to the original launch label.

Window discovery and target resolution share the same alias matcher. A cached
launch label is associated with live process windows only when its HWND, PID
and executable identity still match a fresh permitted enumeration. This includes
owned dialogs without relying on their localized titles. Catalog fallback is
read-only; discovery never starts a registry scan or bypasses the current policy.

An element-addressed left double-click on a fresh Explorer ListItem exposing
Invoke uses one default invocation, matching file/folder open semantics. The
driver's posted count=2 sequence can otherwise only select the item. Other
apps/roles, right/middle clicks, triple clicks and pure pixel clicks retain their
gesture; stale tokens and unavailable elements still fail validation. No failed
double-click is automatically replayed as an invocation.

The driver boundary sends `element_token` without the plugin's legacy
`element_index` and `snapshot_id` aliases. On `session_ended`, a new driver
session clears cached image/tree identities; a refused input is not replayed
and returns `observation_required`. Read-only discovery/capture may recover.

The Windows control banner compiles against PowerShell's reference assemblies
plus the Windows Forms/Drawing dependency assemblies on Core; loaded runtime
assemblies are not a substitute for that reference set on .NET 10.

The control indicator uses a persistent status pill at 1.5 times the compact style's
linear dimensions (30px CJK text, 21px horizontal and 15px vertical padding,
minimum 135x63px body) and a saturated
blue (#1A5CE0) screen-edge glow. The denser falloff is rendered into one surface
per monitor, never by starting duplicate overlays. Physical Escape interruption,
click-through behavior, no activation, and capture exclusion remain unchanged.

The caption file is `banner-text.txt` on both sides of the Node/native boundary.
Native polling dispatches caption rendering onto the Windows Forms UI thread.
The capsule keeps the same HWND, position, dimensions and DIB throughout control.
Caption updates replace pixels in place, without hiding or recreating its window.
The default status is `AsterDesk 正在控制你的电脑`; active calls replace that
status with their operation/object. The separately anchored `· Esc 中断` hint
stays visible on the right. Long status text is ellipsized inside its fixed slot.
Glyph paths retain winding fill after resets so overlapping CJK strokes remain
solid instead of cutting holes into each other.
Settled successful calls return to the default status. Only the latest failed activity displays the error hint,
while older failures remain in the panel timeline. A result code alone is not a
failure: a verified `target_window_closed` outcome must not show an error.

The indicator starts on the first CUA discovery/control call, stays visible
between calls and throughout model thinking, and releases on the matching host
turn's completion/abort, a replacement turn, explicit stop or plugin unload.
A known active turn never expires because of tool inactivity, even beyond the
legacy 15-minute TTL (which applies only to unattributed callers). Driver exit
invalidates input state but preserves the task indicator; the lifecycle sweep
can restore an unexpectedly exited banner without sending app input. A consumed
physical Escape prevents restoration. The native heartbeat remains a separate
orphan-process guard, not an agent-idleness timer.

Escape files are scoped to the control lifetime, not persistent user intent.
Matching turn completion, explicit stop and plugin unload clear the Escape
marker even if the helper has already exited. Verified teardown also removes
shutdown, heartbeat and owner files; timeout retains the shutdown request.
An old teardown cannot clear a newer frame's files, and late stdout from an old
helper cannot interrupt its replacement. Before first discovery, an orphaned
Escape marker without an active frame or recent owner/heartbeat is discarded.
A recent unhandled press survives process replacement. Clearing disk markers
never resets an in-process emergency-stop latch: queued calls remain blocked
until explicit restart, and interrupted results report `retry_safe=false` with
`next_step=stop` consistently.

## Short-task guidance and image presentation

The core `computer-use` skill contains the ordinary observe/action/verify loop,
current-snapshot rules, completion evidence and safety/stop behavior. Detailed
wait/value/crop/key diagnostics and custom table/game workflows are separately
registered skills (`computer-use-details`, `computer-use-custom-surfaces`),
loaded through `Skill` only when needed. Existing Office skills remain separate.
Tool descriptions retain purpose, parameter semantics and critical limits;
they do not repeat the full workflow. Manifest and runtime descriptions match.

A partial tree may expose an explicitly returned, current token-bound control
when `snapshot_actionable=true`; it cannot prove absence. An unchanged UI or
`hit=none` cannot establish a delivery-backend or coordinate-mapping failure.
Condition waits must use real UI conditions, never fabricated text as a timer.
This changes guidance only, not tool signatures, defaults or runtime guards.

Every presented tool result includes a `text`/`images` envelope, including an
empty image array for tree-only observations and actions. The host sends the
bounded compact text to the model, while retaining full structured diagnostics
and the original tree in details. It must not serialize repeated text and raw
element records into the model message just because a screenshot was omitted.
The runtime retains the full source tree; token input remains limited to the
rows displayed by the latest observation or query.

Queries separate traversal from presentation: capture at least 400 nodes (or
the larger requested `max_tree_nodes`), then limit matching rows to the requested
budget. Non-query observations keep their existing capture limits. Preserve the
full captured source for subsequent local filters, but authorize token input
only against the most recently displayed rows. Input, target replacement and
untrusted observations still revoke snapshot reuse. An increased node/depth
budget refreshes an incomplete cached search. `query_complete` describes source
coverage, `query_match_count` counts captured matches, and
`query_output_truncated` distinguishes omitted matching rows from an incomplete
traversal. Incomplete searches include a text warning and a suggestion to expand
the node/depth budget with `refresh=true`; zero hits cannot prove absence.
Empty query results never fall back to an unrelated unfiltered Markdown tree.

Automatic development-plugin reload waits for all participating host turns and
pending RPCs to finish, including the gaps between tool calls. Matching turn-end
events and session cancellation release the hold; old terminal events cannot
release a newer turn. Explicit reload/unload and process disposal retain their
immediate semantics. This protection belongs to the desktop host, not the CUA
plugin package; installing the plugin alone cannot enable it on an older host.

Native helper compilation writes to `ocu-tmp/native-cache` in plugin data,
never the watched source directory. Standalone use defaults to a system-temp
cache; `OCU_NATIVE_CACHE` remains an explicit override. Cold compilation and
cache cleanup must not trigger development-plugin reloads.

The skill prepares required deferred tools in groups of at most four exact
names before interacting. It distinguishes duplicate labels using surrounding
UI evidence, and stops when the user's requested condition is established.
For playback-state-or-progress tasks, the requested track and artist together
with the current player's Pause control in a fresh, non-loading observation
are state evidence; a successful click or a search-result icon is not. Such
tasks do not require additional progress measurement or ad-hoc shell APIs.

When a region is requested, the overview can be downscaled independently of
the detail image. Presentation reports both attached sizes and numerical
mappings back to source screenshot coordinates in text and structured data.
All region and click coordinates remain in the source coordinate system.
This does not alter input delivery, snapshot validation or wait contracts.

## Capture selection

Windows screenshot observations first try Windows Graphics Capture (WGC) for
the exact policy-checked HWND/PID. The helper validates ownership, visibility,
minimization and physical window geometry. It does not activate the window,
send input, capture the entire desktop or select another window of that process.
WGC uses a free-threaded frame pool, one frame, and deterministic disposal of
the frame, session, pool, device and textures. Frame wait is bounded to 1.5s;
the owning JavaScript process bounds the whole helper to 5s (including startup
and compilation), or the remaining observation deadline, whichever is shorter.
Cancellation/session replacement kills the helper and rejects its late result.

The helper is compiled from bundled C# with the selected PowerShell host;
no SDK, package download or new native binary is required on the user's machine.
The Win32 `CreateForWindow` path requires Windows 10 1903 or newer. Runtime
unavailability is reported as a capture fallback, not a silent success.

WGC success supplies the displayed image with `capture_source: "wgc"`.
The driver still collects the UIA tree and its own coordinate frame, without
raising the target. A driver error can degrade the tree while retaining the
WGC image; it cannot make that image authorize unverified coordinates.
When a tree timeout includes a fresh driver PNG and matching physical bounds,
retain that capture independently of the tree. Require explicit matching PID
and HWND, reject cached/stale/foreign frames, and discard all element tokens.
If the frame is missing or cannot be verified, allow at most one bounded
screenshot-only driver read without activation or input replay. Failure keeps
the WGC image viewable but pixel input unavailable. Never reuse an earlier
observation's mapping to repair a new frame. Preserve the original tree error
even when screenshot-only recovery succeeds.
The driver capture backend is opaque to this plugin: do not label it PrintWindow
without implementation evidence. The existing standalone PrintWindow helper
remains unchanged; it is not invoked by this WGC path.

When WGC is unavailable, retain the existing driver fallback and hand-over-gated
foreground behavior. `capture_fallback` names the WGC failure. CDP remains an
optional page-only fallback for a blank driver frame. It does not replace a
successful WGC window capture. A wrong owner, hidden/minimized target or a
window that moves/resizes during capture is refused rather than silently
activated or substituted.

## Coordinates and evidence

WGC content can omit invisible resize borders. Pad to the physical Win32
window rectangle before downscaling to at most 1280 pixels on the longest edge.
Reject unexpected size/bounds relationships rather than guess an offset.

Map pixels to the driver's capture only when its returned window bounds match
the independently measured physical Win32 rectangle or DWM visible rectangle,
and its PNG dimensions are available. Convert source screenshot coordinates to
physical window coordinates, subtract the driver-frame origin, then scale to
the driver PNG. Never infer a transform from a whitelist of DPI ratios.
Points in padding outside the driver frame are refused. Cache capture geometry
separately from element geometry; pixel-to-UIA hit testing requires verified
matching physical element bounds. Recheck the live HWND/PID and driver bounds
before coordinate click/drag; moved, resized, minimized or unverifiable targets
require a fresh observation without sending input. Otherwise return
`pixel_coordinates_available: false`; pixel click/drag returns
`capture_coordinate_mapping_unavailable` with `delivery: "not_sent"`.
Fresh, independently validated UIA element tokens remain usable. A tree-only
refresh revokes the previous mapping. A subsequent driver-attached image
replaces the image source and mapping together.

Capture failures preserve sanitized error codes and at most 4096 characters of
helper diagnostics, including stderr and structured errors on nonzero exit.
Output remains byte-bounded; cancellation still aborts instead of falling back.

The existing uniform-image heuristic withholds suspicious images conservatively;
it can also reject genuinely empty content. `blank_capture` means the cause is
unknown; `blank_while_foreground` adds only the observed foreground fact.
Neither establishes occlusion, PrintWindow failure, a broken GPU compositor,
CDP visibility throttling, or whether retrying would succeed.

WGC targets one HWND. Do not promise inclusion of independently owned menus,
dialogs or every secondary window; enumerate and observe the intended HWND.
Protected content, minimized windows, HDR fidelity and application-specific
rendering require separate acceptance. CDP success proves only that the selected
page target returned a frame, not complete native-window coverage.

## Validation

The driver adapter explicitly requests `tree_format: "elements"` for UIA reads.
Driver 0.37 defaults to Markdown, which is presentation text, not an actionable
structured snapshot. An explicit schema rejection of this optional field permits
one read-only legacy retry; UIA timeouts and input actions are never replayed by
this compatibility path. `list_apps.query` filters names, paths and titles before
returning installed/running records; an omitted query preserves the full list.
The skill uses this filter for named app discovery and requires fresh observation
after plugin reload. A foreground failure must not be masked by an agent-written
CDP script during plugin acceptance.

`capture-health.test.js` covers observe-to-input routing, tree degradation,
fallback, missing mapping and session replacement. `window-capture.test.js`
covers subprocess termination, output bounds and native coordinate validation.
`powershell-scripts.test.js` parses the wrapper and invokes an invalid HWND on
both installed PowerShell hosts, exercising the actual C# compiler.

With `COMPUTER_USE_WGC_TEST=1`, `wgc-native.test.js` creates its own green test
window and magenta occluder. It verifies that both PowerShell hosts return the
target pixels, preserve foreground during capture, and reject mismatched PID
and minimization. This is isolated native evidence, not acceptance against the
user's running CEF applications or installed AsterDesk plugin.

References: [CreateForWindow](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow),
[free-threaded frame pools](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.direct3d11captureframepool.createfreethreaded),
[CDP page screenshots](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-captureScreenshot),
[PrintWindow contract](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-printwindow).
