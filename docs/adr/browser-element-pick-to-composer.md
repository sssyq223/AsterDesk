# ADR: Browser element picks go to the Composer as HTML files

- Status: Accepted
- Date: 2026-12-31
- Related: [ADR 0170](0170-work-panel-browser-as-bundled-plugin.md),
  [browser tab audio](browser-tab-audio-control.md)

## Context

Users want to point to a page element while writing a request. The page is
untrusted. The bundled Browser toolbar is a plugin view, not the owner of
the guest debugger or the chat draft.

## Decision

Main runs Chromium inspect mode only for a user pick in the visible Browser.
It reads the selected subtree in the clicked document's isolated world and
bounds traversal and output. The toolbar receives status, not page markup.
This avoids injecting a picker into the page or giving plugins draft access.

Main offers the reference to the owning conversation's main Composer over a
one-use message port. On acceptance it uses the existing paste writer and
rechecks page ownership and cancellation before granting the scratch file.
The Composer rechecks the draft and acknowledges insertion or refusal.

## Consequences

A removable file card keeps large HTML out of the editor. The user decides
when to send the draft. Filtering reduces exposure but cannot remove all
private page content. Cancellation before the grant discards the pending
file. If a live renderer misses the acknowledgement deadline, Main retains
the file under normal session scratch rules because the draft may refer to it.
