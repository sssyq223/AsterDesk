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

## Browser tab audio

The first-party browser toolbar mutes only its visible owned tab. Mute survives
navigation and conversation switches and clears on tab/session disposal. Both
DOM and native Electron guest backends passed isolated audio/state/security
acceptance. Public SDK and agent automation remain unchanged.

## OpenAI Fast mode

Model settings grant explicit permission before `/fast` can opt a session into
the priority tier. Composer marks active Fast mode and notices explain higher
price or plan consumption. Drafts, fork/restart, backed-up v28 migration and
offline wire payloads are covered; no live provider speed or billing is claimed.

## Remaining independent candidates
- Basic full-duplex Live Voice calls, excluding work-session integration.
- User-provided startup video.

Experimental cloud sync, foreground cache warming, voice work-session integration
and capabilities with an existing equivalent remain excluded.
