# ADR: Optional plugin custom Settings window

- Status: Accepted for implementation; packaged acceptance pending
- Date: 2026-12-07

## Context

Generated fields cannot express a companion plugin's categorized settings and
read-only history. Contributed work-panel pages already provide isolated HTML
and a plugin-owned backend, but the standard Settings action does not reach them.

## Decision

Add optional `ui.settingsView`, referencing an existing contributed view and
requiring its existing `ui.view` grant. Reuse PluginPanelHost, preload, session
partition and network rules. Track settings separately from the ordinary
panel/widget and keep native controls bound to the sending window. Main-window
IPC checks project activation; the runtime checks permissions, declaration and
the entry's lexical and real-path containment on each open.

Plugins without the declaration keep the generated form from ADR 0159.
Disabled plugins and launch failures can still reach that form; failures remain
observable. Reload, disable and unload close both detached windows. No database,
stored setting, new permission, process ownership or work-panel routing changes.

## Consequences

Rendering arbitrary HTML inside the generated React sheet would add a second
embedding boundary. Reusing the ordinary panel would replace the chat widget.
A dedicated existing panel container avoids both and reuses existing plugin UI.
Work-panel and settings pages can coexist and must preserve local unsaved drafts;
plugins remain responsible for persisting through their existing settings APIs.
Old hosts ignore the optional declaration; companion packages retain their
workspace entry and detect the new API before calling it.

### Launcher separation (2027-01-02)

A declared settings view is not a general-purpose New tool. Main derives an
optional settings marker within each loaded plugin's view catalog entry, so
the renderer can filter only the launcher without joining independently
refreshed plugin and view lists. Existing tabs and the full catalog keep the
view; the Settings action and view-open authorization are unchanged. The marker
is additive internal metadata, not a new manifest option or SDK capability.
