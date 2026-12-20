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
optional project association, leader, team-created members, lifecycle, and
ordered typed discussion messages. The leader and each member have durable
Agent sessions, while the aggregate owns their team-scoped roles and instruction
snapshots. Member instructions apply only inside that team's member session and
cannot change its fixed Agent identity, tools, project, or permission ceiling.
The aggregate does not copy or merge Agent transcripts. Team timeline entries
have explicit speaker identity. Completed member responses are projected into
the shared timeline. Team content is never treated as human authorization.

A team begins in discussion. The leader infers the useful perspectives from
the user's question and creates only the members needed for that discussion.
The user is not required to choose a preset roster. The leader and members may
ask the Host to invite another team member. The Host derives the parent identity,
checks team membership, and enforces resource and recursion limits. Requests
and completed responses are visible in the shared timeline with speaker
identity, making exchange and correction between members part of the discussion.
The leader facilitates the discussion and publishes an analysis summary.
Creating or discussing a team does not automatically create implementation
tasks or start code changes.

The host validates team membership and session references and supplies bounded
projections to the renderer. Team create and send operations derive the caller
from authenticated runtime context rather than model-provided team or parent
identifiers. The Host records requests and responses and admits delivery within
team resource limits. Team membership or messages do not grant session control,
raise permission ceilings, or authorize execution. Members communicate through
Host-mediated team operations rather than direct peer or A2A channels. When a
member's Agent uses nested subagents, those remain ordinary Task children owned
by that member's runtime. The work panel may display the member's execution
tree through a Host-validated projection.

For a Leader prompt, the Host derives temporary role context from the active
Leader session and the team's stored roster and discussion. A member receives
the same bounded roster and recent discussion only when the Host ledger
identifies the exact delivery as a team dispatch to that member. The projection
is limited to 32 active members, the latest 24 discussion entries, and 12,000
discussion characters. Ordinary sessions and directly opened member sessions
do not receive team role context. The runtime treats all projected team data as
untrusted and removes the temporary role block after the turn.

Team conversations appear in the ordinary conversation organization surface
and support its existing pinning and project grouping behavior. Opening one
shows the shared team timeline, team roster, and work-panel context. It does
not add a top-level navigation destination.

### Bundled orchestration (2026-12-15)

A fresh installation could open a team without the tool needed to invite
members. Ship the reviewed Session Orchestrator through the existing built-in
plugin distribution (ADR 0241), amending the marketplace requirement in ADR
0237. This makes a high-risk tool available by default on new profiles. It
retains the existing plugin ID, permissions, project scope and approval path.
Users can disable the bundled plugin. The composer keeps unsent input and
explains how to enable the plugin when it is unavailable.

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
cross-process contracts. Analysis-only discussions still end with a summary.
When the user requests implementation or execution, the Leader's plan-bearing
summary starts the Host-owned tracked plan, run and dispatches automatically.

## Validation

Coverage must include additive migration from existing databases, creation and
reload of a team, dynamic member creation with scoped instructions, ordered
member-to-member exchanges, summary publication, project and pin organization,
stale session references, idempotent and bounded Host dispatch, permission and
membership checks, and a discussion journey that creates no implementation
task. Member work-panel projections must be bounded, scoped to actual team
membership, and preserve existing Task lifecycle semantics.


### Display refinement (2026-12-18)

The compact discussion now renders member execution as one progress card per
Host dispatch root. Stored shared entries and private Agent transcripts retain
all original content. The work panel exposes a read-only plan canvas, actual
delivery ledger and paged, streaming full member conversations. This changes
presentation only; Host ownership, collaboration and permission boundaries stay
the same.
