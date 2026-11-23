# ADR: Shared agent pointer appearance

- Status: Accepted for implementation
- Date: 2026-11-20
- Related: [Bundled work-panel browser](0170-work-panel-browser-as-bundled-plugin.md)

## Context

The embedded browser drew a dark arrow with action text. The external CUA
driver drew a different outline, session colors and its own action badges.
The requested behavior is the same CUA outline on both surfaces, filled with
the user-message bubble color, without action text.

## Decision

Use `plugins/computer-use/cursor-style.json` as the versioned geometry asset
for both renderers. Electron bundles it into the host; the distributed plugin
includes the same file. Preserve CUA's logical dimensions and hotspot. The
outline's upstream MIT attribution accompanies the asset.

Add optional `agentCursor: { fill, stroke }` to `PluginAppearance`, returned by
`app.getAppearance` and delivered through the existing `appearance:changed`
event. Values are complete six-digit HEX colors resolved by the host, never
model-controlled styling. The fill follows the literal bubble preset/custom
color; the stroke uses contrasting black or white. Dark mode uses the existing
default black bubble. The frame and browser tab accent palette stay separate.
Initial plugin-process environment values use `PI_AGENT_CURSOR_FILL` and
`PI_AGENT_CURSOR_STROKE`. Older hosts/plugins remain compatible.

The CUA plugin compiles a text-free, single-arrow dotLottie source with the
installed driver's trusted local `cursor-theme build` command. Every semantic
action uses that same arrow. Bounded files are cached in plugin-private
storage, selected with `CUA_DRIVER_CURSOR_THEME_DIR` and
`set_agent_cursor_theme`. No upstream binary, shared installed theme, or input
routing is replaced. Stale palette builds cannot repaint a newer choice or a
replacement driver. A recovered session reselects its theme.

CUA v0.37.0 exposes badge visibility only as the persistent driver-level
`cursor.badges` setting. The explicit request to remove CUA text is implemented
with `set_config({"cursor.badges":"off"})`; this also affects other clients
using that user's driver configuration. Other saved driver preferences are
preserved. This limitation is surfaced to the user and documented, not hidden
by modifying or redirecting the driver's home directory.

## Consequences and validation

Cursor styling does not change screenshot/click coordinate mapping, foreground
ownership, stop behavior or task-scoped presence. Compiler or unsupported-driver
failures remain visible in Computer Use panel diagnostics and do not replay or
block an input action. No driver update/install occurs automatically.

Verify palette changes, stale-build cancellation, native theme compilation and
preview, text-free actions, literal custom colors, precise Chromium hotspot
placement, background webview clicks, and activity cleanup.
