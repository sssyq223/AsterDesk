# ADR: Conversation-owned browser tab selection

- Status: Accepted
- Date: 2026-12-27

## Context

Manually opened pages were not discoverable through the Agent target map.
Requiring a toolbar handoff preserved the live document but added an unnecessary
user step. Following the visible tab instead would let a user tab switch redirect
an in-flight Agent workflow. Main's bounded cache also cannot represent every
restored work-panel tab.

## Decision

Keep presentation and the Agent target independent. Add `pi.browser.listTabs()`
and `pi.browser.selectTab(tabId)` behind the existing `browser.cdp` permission
and trusted tool invocation session identity. Browser exposes `tabs` and
`selectTab`; BrowserREPL exposes `tab.tabs()` and `tab.select(tabId)`.

The trusted first-party renderer reports its session's full tab metadata through
the existing plugin-view context. Main validates ownership and overlays live
guest state. Listing is side-effect-free. Selection binds only an existing loaded
guest and never activates, navigates, reloads or reconstructs a page. A single
available candidate may be adopted automatically; multiple candidates require
explicit selection. A closed or evicted selected target fails until explicitly
reselected instead of falling through to another page.

Remove the interim toolbar handoff, its private IPC and state. Do not alter the
process model, partition, guest cache cap, permission boundaries, input trust or
session isolation. No persistent format or database migration is needed.

## Alternatives

- Visible-tab targeting is simpler but races with user navigation and tab switches.
- Toolbar handoff preserves identity but unnecessarily blocks natural requests.
- Enumerating only live guests omits restored or evicted tabs and misrepresents
  the conversation's work-panel directory.

## Consequences

The API gains stable IDs and separates `active`, `selected` and `available`.
Unavailable pages require the user to open them; automation must not silently
reload them or use another browser. In-flight actions and returned state remain
bound to their captured guest, and UID ownership remains guest-specific.
Tests cover the manual multi-tab user path, cross-session rejection, stale
selection/UIDs, cache eviction and concurrent selection changes.
