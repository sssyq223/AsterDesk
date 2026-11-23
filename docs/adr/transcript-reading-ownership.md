# ADR transcript-reading-ownership: Share renderer history and search views

- Status: Accepted
- Date: 2026-09-13
- Amends: [ADR session-content-search](/adr/session-content-search)

## Context

Search navigation added a pane-local controller alongside ordinary history
paging, a global target handoff, and live/model caches. These independent paths
needed separate cancellation and rewrite handling. Nested assistant answers
were searchable but had no top-level transcript row, while Markdown could hide
the source characters that matched a query.

## Decision

The renderer store owns one transient `TranscriptView` per retained session.
Ordinary paging and search use the same read actions and physical cursors;
MainChat and the subagent dock use the same projection. Target reads use the
pending view identity; page reads use an explicit request token so a verified
continuity update can preserve the in-flight page owner. Replacement, eviction,
return to latest, and canonical edits invalidate stale target or page completions.
A new append-only turn invalidates search, not ordinary history. Ordinary history
always uses the current canonical value for overlapping rows, including
streaming-to-complete transitions. Explicit search retains its selected historical
snapshot until the user leaves it or starts a turn.

Transcript edit/retry commits explicitly release the owning session's view in
the same state update that replaces messages and starts the turn. This must not
rely on the idle-to-idle rewrite observer: a new UUID and a running flag can be
published together, otherwise the ID-based display merge keeps both old and new
same-text user revisions. Revision activation, withdrawal, smart-stop truncation,
and action-page recovery use the same session-scoped invalidation; confirmed
deletion releases reads before awaiting its refreshed page. Releasing a view
also retires its pending target identity/page token and search-owned dock.
Other sessions and ordinary append-only starts keep their reading ranges.

After a rewrite, earlier unmodified history may be paged again from the canonical
physical before cursor rather than preserving an unproven snapshot or old page
request. This does not enlarge the latest cache or change durable revisions,
prompt transport, or model input.

Before an advancing bounded latest page replaces its cache, an ordinary reading
view retains the already-displayed bridge plus one shared boundary, only when
IDs prove both joins. It does not fetch extra history or enlarge the latest
cache. The original before cursor is preserved. A one-shot page marker permits
only a prefix retirement, not content rewrites or interior deletions; normal
eviction, cancellation and authoritative-edit invalidation still apply.
The first such advance may create the ordinary view from an active or retained
pane even if the reader has never loaded older history. It retains only the
retired displayed prefix and shared boundary, with that pane's known physical
before cursor; missing cursors are never inferred from message counts. The
shared suffix must not contain deletions or revisions. This view is published
synchronously before cache replacement, so both switch paint-ahead and final
selection already have continuity rather than repairing it in a render effect.
Unseen prefetches and evicted panes cannot create this view.
Warm retained panes now reuse their canonical projection without a local
conversation clamp or a second cached selection commit. A physical latest-page
advance may start inside an ordinary reading view that already holds the entire
previous tail, not only after its final row. Require all retiring identities in
that view and an unchanged shared suffix before issuing the one-shot marker;
keep its before cursor, loading state and pending page token. Unseen/evicted
cache paint-ahead remains bounded. Background revalidation is not skipped based
on summary equality, and does not put a ready warm pane into foreground loading.
A newer local canonical publication supersedes an in-flight idle page read;
active append-only streams still merge. Background authoritative rewrites also
retire reading snapshots before those snapshots can be revealed again.
The displayed identities are refreshed from the pre-retirement canonical cache,
so background completion cannot freeze an obsolete streaming payload in history.
Missing canonical identities reject preservation rather than resurrecting deletes.
For verified page replacements only, a complete row's same-ID/role/revision
`displayTruncated` prefix preview is not an edit. This exception is local to page
continuity and its one-shot marker; ordinary rewrite/delete semantics stay strict.

Navigation diagnostics must not become normal navigation work. The temporary
scroll-geometry sampler is disabled unless the current renderer session explicitly
sets `sessionStorage["asterdesk.debug.scrollDiagnostics"] = "1"` before entering
a pane. An absent/denied storage entry installs no sampler, observer, listeners,
or diagnostic IPC. Opted-in captures retain the six-second/1600-sample bounds
and geometry-only payload; removing the key disables the next capture.

File-reference openers read their session/workspace/actions at click time instead
of subscribing every retained link to global navigation. The click's captured
session remains the owner of asynchronous resolution; a late response cannot
open a panel or emit a failure toast after switching to another session. This
changes neither physical history limits nor durable/model history.

Reading views never populate runtime/model caches. A message action hydrates
canonical input when history is partial or display-limited, then rechecks the
session, run, navigation, and message-snapshot ownership before publishing it.

The additive `SessionDetail.navigationParent` field carries a nested target's
latest owning Task as capped display context. It does not widen the physical
page or change its cursors. Existing uncapped and ordinary reads omit it. The
renderer reveals the Task and locates the answer in the existing details dock;
missing parent context is an explicit navigation failure.

Parser-owned source offsets map hidden Markdown syntax and destinations to
visible elements. User text and file chips preserve equivalent source offsets.
Literal rendered matches use CSS ranges; source-only matches highlight their
owning element. The shared browser focus effect releases bottom following and
bounds layout correction by a deadline or the first reading gesture.

## Consequences

This removes the global target transfer, pane-local navigation controller, and
separate ordinary-history load lock. Live/model cache ownership, transcript
storage, IPC allowlisting, and protocol version remain unchanged. The optional
parent projection is backward compatible for existing session readers.

Navigation does not load an entire transcript into the renderer. The derived
transcript layout now shares an ID-to-last-valid-physical-position index, so
warm stable-ID reads do not rescan following image payloads. Append updates the
index incrementally; canonical rewrites invalidate it, including equal-length
rewrites. Only identities and positions are retained, never message bodies.
Cold layout construction still scans and validates records; legacy offset-only
layouts retain the scan fallback. This is not a guarantee of bounded cold-load
CPU or latency. Parent projection and durable transcript ownership are unchanged.
Complete selected message text can still be large, by design. Source-only
matches identify the visible owner rather than reproducing hidden Markdown as
extra UI copy.

## Validation

Renderer state tests cover competing reads, streaming during ordinary paging,
new turns, pane eviction, same-ID rewrites, and canonical action preparation.
Server rendering tests exercise nested answers, collapsed Task disclosure,
Markdown destinations and delimiters, file chips, long messages, and CRLF source
offsets. Browser-effect unit tests cover geometry, gesture interruption, and
StrictMode-style cleanup/replay. Host tests cover bounded physical pages and
latest parent context outside the page. The interaction contract is
`E2E-SESSION-content-search-and-message-navigation`; these unit/rendering checks
do not claim a completed native-app E2E run.

`transcript-action-recovery.test.mjs` combines the production action slice,
reading runtime, and display projection with synthetic session rows and stubbed
APIs. It covers an ordinary view present before running, stop then same-text
edit/retry, the atomic running/rewrite commit, revisions 2/2 versus 3/3, delayed
old-page rejection, legal earlier-history reload, and two concurrent clicks
producing one prompt request. It also covers revision/withdraw/delete after
navigation, smart-stop truncation, and append-only history retention. These
checks demonstrate a display-ownership defect independently of request count;
they do not establish whether a reported real session sent duplicate requests.
