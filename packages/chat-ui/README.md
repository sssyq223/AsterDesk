# Shared chat UI

Browser-only presentation components used by the desktop renderer and remote
companion. Do not import Electron, desktop stores, filesystem APIs, or transport
clients into this package. Hosts own data projection and capability callbacks.

- `assistant-work` projects SessionTask receipts, titles, metadata and receipt-specific states.
- `assistant-time` shares time breaks, localized labels and the local day
  refresh hook. Hosts supply only visible rows in chronological order.
- `transcript`: message frames, tool/process disclosures, approval/question cards,
  and tool labels/icons.
- `markdown`: `ChatMarkdown`, the shared React Markdown + GFM renderer. Hosts can
  add plugins and element renderers; they must enforce their own capability and
  URL policy. The default renderer does not execute raw HTML.
- `messages.css`: message and disclosure geometry, including user bubbles.
- `prose.css`: prose, lists, tables, code, and optional math/diagram presentation.
- `readability.css`: transcript typography and spacing. Mount transcripts under
  `.thread-content` and load this after message/prose styles. Provide design
  tokens at the host boundary instead of copying component selectors.

The desktop retains its sanitized HTML/math pipeline, streaming block handling,
syntax highlighting, file navigation, and preview callbacks. The remote renderer
allows explicit HTTP(S)/mailto links and renders image alt text; attachment bytes
continue through authenticated, user-initiated loading. Sharing the parser does
not grant desktop file or network capabilities to remote Markdown.
