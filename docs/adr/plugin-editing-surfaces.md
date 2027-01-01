# ADR: Plugin editing surfaces preserve document and preference ownership

- Status: Accepted for implementation; Electron acceptance tracked separately
- Date: 2027-01-02
- Amends: [ADR 0303](0303-work-panel-views-as-webview.md),
  [ADR 0260](0260-plugin-runtime-theme-apis.md)

## Context

Editors need layout control, a detachable document, local pixel crops, synthetic
CSS feedback and reversible application trials. The default work-panel backend
is a persistent DOM webview: moving that element to another BrowserWindow would
recreate its guest and lose unsaved edits. Switching every plugin back to native
views would revive the layering defect that ADR 0303 addressed.

Theme CSS already uses scoped selectors, semantic tokens, declared variables and
asset sanitation. A preview must not disclose conversations or promote a user's
picked file into a screenshot-readable asset. A trial must not overwrite a newer
committed preference when it expires.

## Decision

1. Keep the default backend and browser behavior. A newly created explicit
   `layout: "focus"` work-panel editor opts into the existing native surface
   backend. Reparent that same surface for detach/dock; never migrate a live
   webview, reload a document to fake preservation, or persist transient layout.
   Retain blocking-overlay hiding and Main-owned sender/context authorization.
2. Main owns view layout/placement/crop policy. Trusted renderer events carry
   only validated layout intent, never filesystem/database authority. Crops
   target the calling guest, with bounded dimensions/concurrency and checks
   before and after asynchronous capture.
3. Preview uses a separate synthetic, ephemeral sandbox, no app preload and no
   user DOM. Reuse CSS sanitation, but restrict pixels to bounded raster
   snapshots in package/private-data roots. Expose a versioned capability catalog
   rather than claiming a full upstream/live-app DOM.
4. Trial uses the existing renderer appearance event and native theme reaction
   only in memory. A separate scriptless confirmation window cannot be restyled
   by candidate CSS. Keep alone persists through Host; rollback rereads the
   latest committed preference. Owner revocation and cleanup retain the
   accepted-write boundary.

## Consequences and alternatives

- Existing views, browser guests, themes, saved IDs and user preferences remain
  unchanged. Editors explicitly accepting native placement also accept its
  layering trade-off; ordinary webviews do not gain state-preserving detach.
- No database schema, new permission, renderer database access or process-model
  change is required. New optional contribution fields and bridge calls are
  backward-compatible and permission-gated.
- A screenshot of the real application was rejected for preview privacy. The
  synthetic fixture supports common tokens/scoped CSS but cannot reproduce every
  theme selector, asset format or upstream scene. The bounded trial checks the
  actual app instead.
- Serial quotas, cancellation and owner cleanup are required; a hidden window is
  not itself a security boundary or a resource bound.

The normative API and acceptance cases are in
[Plugin editing surfaces](../spec/07-plugins/plugin-editing-surfaces.md).
