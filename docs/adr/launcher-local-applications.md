# ADR: Launcher-owned discovery and opening of local applications

- Status: Accepted
- Date: 2026-12-12
- Amends: [ADR 0072](0072-global-plugin-launcher.md)
- Upstream reference: PI-Desktop's local application launcher decision,
  revision `22c68e487`

## Context

The existing global launcher opens plugin panels. Users also need to find and
open installed applications without leaving their current task. An executable
path supplied by a renderer would create an arbitrary process-launch surface.

## Decision

Keep the existing launcher window, list layout, shortcut registry, pinyin search,
plugin eligibility and successful-open history. Main discovers applications from
Windows Start Menu shortcuts, macOS application bundles and Linux desktop
entries using bounded, cached scans. Discovery does not launch probes.

Only the current launcher's top-level frame may use the additive `apps` and
`openApp` IPC channels. Neither channel is placed in the internal invoke map,
remote control API or plugin bridges. Renderer metadata contains opaque IDs,
names, source tags and bounded icons; executable paths and arguments remain in
Main. Opening resolves an ID against Main's catalog and checks the target again.
Windows opens the discovered shortcut to preserve its arguments. Linux parses
the installed desktop entry into an executable and arguments and never uses a
shell. No renderer-provided command, path or arguments are accepted.

Device-local launcher preferences keep pins and application recency separately
from the legacy plugin history. Failed opens remain visible and do not update
history or close the launcher. Late results cannot dismiss a newly reopened
launcher. Application discovery failure does not hide plugin panels.

## Consequences

The launcher becomes an explicit local-user capability, not a tool available to
agents or plugins. No database, RPC or Plugin SDK change is required. Catalog
entries may become stale; missing applications produce errors rather than a
fallback launch. Platform readers have injected filesystem and launch boundaries
so tests never start the user's applications.

## Alternatives

- Renderer-supplied executable paths: rejected because sender validation alone
  would not constrain a compromised launcher page.
- Plugin-visible application APIs: rejected because existing plugin permissions
  do not authorize general local application discovery or launching.
- A second application launcher: rejected because the existing shortcut and
  search interaction already provide the user entry point.
