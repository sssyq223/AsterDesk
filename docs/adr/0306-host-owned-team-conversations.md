# ADR 0306: Host-Owned Team Conversations

- Status: Accepted for implementation
- Date: 2026-12-13
- Decision: Team conversations have a Host-owned aggregate and shared discussion timeline
- Amends: ADR 0165, ADR 0237, ADR 0239

## Context

Users need a persistent place to discuss a question with a leader and selected
team members, then receive an analysis summary. The conversation must remain
available from the ordinary conversation list, including existing pin and
project organization. A normal Agent transcript is scoped to one session and
cannot safely represent messages from several speakers in one shared timeline.

The existing Task family is the bounded execution mechanism for nested
subagents. Durable session collaboration is a separate reviewed mechanism for
contacting existing sessions. Neither mechanism supplies a first-class team
roster or shared public discussion record.

## Decision

Rust host-core owns a durable Team Conversation aggregate containing its title,
optional project association, leader, invited members, lifecycle, and ordered
typed discussion messages. Existing Agent Session IDs identify the leader and
members. The aggregate references those sessions and does not copy or merge
their transcripts. Team timeline entries have explicit speaker identity.
Leader responses and member collaboration deliveries continue through their
ordinary Agent transcripts, with completed responses projected into the shared
timeline. Team content is never treated as human authorization.

A team begins in discussion. The leader may invite selected members as the
question requires, facilitate exchanges, and publish an analysis summary to
the shared timeline. Creating or discussing a team does not automatically
create implementation tasks or start code changes. A later user request for
implementation is outside this discussion-and-summary lifecycle.

The host validates team membership and session references and supplies bounded
projections to the renderer. Existing host-owned session collaboration remains
the reviewed path for contacting durable member sessions. Team membership or
team messages do not grant session control, raise permission ceilings, or
authorize execution. Members cannot message one another through a peer or A2A
channel. When a member's Agent uses nested subagents, those remain ordinary
Task children owned by that member's runtime. The work panel may display the
member's execution tree through a Host-validated projection.

Team conversations appear in the ordinary conversation organization surface
and support its existing pinning and project grouping behavior. Opening one
shows the shared team timeline, team roster, and work-panel context. It does
not add a top-level navigation destination.

## Compatibility and migration

The storage change is additive. Existing sessions, transcripts, collaboration
messages, and Task behavior remain readable and unchanged. Team records reference
existing sessions and are deleted or marked unavailable according to explicit
Host-owned referential semantics when a referenced session is removed. Sidebar
and project organization must continue to preserve existing preferences.
Renderer, Electron, shared contracts, and Host RPC changes are additive and
validated at their boundary.

## Consequences

The shared discussion has stable ordering and speaker attribution independent of
any individual Agent transcript, while Agent transcripts retain the ordinary
delivery and response history for each session. Team membership, discussion
state, and execution state have distinct owners. This adds a Host storage migration and
cross-process contracts. The initial scope ends with an analysis summary and
does not define an implementation approval or automatic work-dispatch flow.

## Validation

Coverage must include additive migration from existing databases, creation and
reload of a team, ordered messages with distinct speakers, member invitation,
summary publication, project and pin organization, stale session references,
permission and membership checks, and a discussion journey that creates no
implementation task. Member work-panel projections must be bounded, scoped to
actual team membership, and preserve existing Task lifecycle semantics.
