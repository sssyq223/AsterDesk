# Unreleased upstream feature alignment

Reference: local PI-Desktop revision `22c68e487` (2026-12-10).
Only complete workflows without an equivalent AsterDesk implementation are in
scope. Official Enhancements and File Manager are tracked separately.

## Local application launcher

The global launcher now finds and opens installed applications alongside plugin
panels, with pinyin search, pins and successful-open history. Failed application
opens remain visible without changing history. Application launch paths and
arguments stay in Main and are unavailable to agents, plugins and other windows.

Validation uses fake operating-system boundaries and a dedicated temporary
Electron profile; it never opens a real installed application.

## Markdown exports

Markdown tables now offer source copy, safe CSV downloads and an accessible
reading preview. Mermaid diagrams export standalone SVG; copying selected
KaTeX formulas produces TeX with the surrounding prose. Verification uses
isolated Electron/Chromium fixtures, including clipboard and download boundaries.

## Remaining independent candidates
- Per-session opt-in priority service tier (`/fast`).
- Basic full-duplex Live Voice calls, excluding work-session integration.
- Browser tab mute and unmute.
- User-provided startup video.

Experimental cloud sync, foreground cache warming, voice work-session integration
and capabilities with an existing equivalent remain excluded.
