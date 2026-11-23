# ADR: Preserve hydrated bodies during same-window page revalidation

- Status: Accepted
- Date: 2026-09-15

## Context

An idle warm session can retain complete assistant text and an older reading
range. Reselecting it requests a bounded latest page. A legal 65,536-character
prefix of a previously hydrated 70,000-character answer was committed as a
rewrite, discarding the reading range even when the physical start stayed 100.
The advancing-page bridge does not cover this case.

## Decision

Normalize explicit content-limited page responses before both the runtime's
precache and the detail returned to selection. Use the current displayed rows,
otherwise the cache, otherwise retained rows, with that source's known physical
window. Require the same explicit message start and matching nonempty ID, role,
active revision, revision root (including absence), nonempty creation timestamp,
and complete status. Only an explicitly truncated, nonempty strict prefix of a
proven complete body may reuse that body. Copy only content; incoming metadata
wins. Never append missing IDs or draw bodies from reading views. Unproven
previews keep their truncation flag.

Host previews include the exact suffix `\n\n[truncated for display; the full
content remains in the transcript]`. Remove that complete suffix only for
prefix evidence; bare prefixes remain compatible. Marker-only and partial or
mismatching markers do not prove a body. Host limits count Unicode scalar values
and include the marker, rather than counting JavaScript UTF-16 code units.

Body completeness is independent of `displayTruncated`, which also describes
non-body fields. Restore a proven body even on tool rows or messages containing
tool arguments/results/calls, thinking (including empty text), or errors. Keep
these incoming fields unchanged and retain `displayTruncated: true` so full-detail
fetches remain available. Only body-only messages may clear that flag.
A renderer-local WeakSet records the identity of messages whose body this helper
restored, allowing repeated reads to reuse those bodies while the aggregate flag
remains true. It neither retains evicted rows nor trusts arbitrary flagged source
messages; unrelated replacements must prove completeness again.

This deliberately does not relax `transcriptWasRewritten`, normalize arbitrary
cache/event writes, or infer windows from row counts. Advancing windows retain
their existing bridge behavior. Unknown timestamps/windows conservatively skip
hydration reuse. No host request, canonical row count, durable revision, model
transport, cold-entry UI, or loading mask changes are required.

## Validation

The production selection/runtime/reconciliation fixture covers switching away
and back, direct selection and eager prefetch, with and without a reading view.
Every publication keeps full bodies, same-text different-ID rows stay distinct,
and incoming metadata wins without mutating the API payload. Counterexamples
cover deletion, edits, revision/role/timestamp/status changes, prefix mismatch,
previously truncated sources, and unknown/different physical windows. The four
positive regressions fail before the fix. Browser verification is separate.
Host-format regressions additionally cover the production 65,536-scalar limit,
ASCII and astral Unicode bodies, nonprefix and marker-only payloads, different
revisions and roots, partial markers, and tool/thinking/error hydration flags.
Repeated reads retain full bodies and reading views while incoming non-body
metadata and its hydration flag remain authoritative. The review regressions
fail on the prior implementation for changed/missing roots and all mixed-field
body restorations, including empty thinking.
