# ADR assistant-long-term-context-and-memory — Long-term context for the personal assistant

- Status: Proposed
- Date: 2026-12-14
- Scope: Personal assistant context selection, recall and evidence for status claims
- Review material: [Proposed runtime behavior](../spec/03-runtime/02-agent-runtime.md#personal-assistant-context-and-recall) and [acceptance scenarios](../spec/06-delivery/04-e2e-test-plan.md#e2e-assistant-long-term-context)

## Context

A person can discuss a job six years ago, a business started three years ago
and tomorrow's project work in one conversation. A later question such as
“Where did we leave mobile sync?” can often be answered from the last worker
handoff. “Has it landed since then?” can require a new observation.
The number of intervening messages tells us neither how
much time passed nor what happened outside the conversation.

[ADR 0301](0301-native-pi-recent-window-compaction.md) already preserves a
coherent recent window alongside a rolling summary. [ADR 0136](0136-active-task-boundary-across-compaction.md)
records a failure where retaining user requests without their outcomes reopened
old work. Long-lived personal chat adds a second risk. Successive summaries can
silently turn “I might start tomorrow” into “I finished it”. A personal profile
cannot resolve either ambiguity.

## Decision

Keep one visible main conversation for the assistant. Each request uses a
bounded view of that conversation. The same exchange can connect a personal
experience, a technical idea and a project decision. Preserve that connection
when the user makes it explicit. A change of subject creates no session,
permission, task or background job.

### Start with the conversation

The runtime supplies the assistant's identity and instructions, applicable
settings and tools, the rolling summary when available, a coherent recent
window and the current request. Preserve steering and active tool exchanges.
The assistant model decides during its normal turn whether it needs more
information. There is no per-turn classifier, automatic search or switch
between work and casual chat. A bounded memory directory can help locate
records when memory is enabled. Personal profile content stays on demand.

During compaction, keep the user's stated reason for a decision, corrections,
constraints, open questions and the stage actually reached. For example,
confusing two dates may prompt a discussion of compression. “I might use this
in my project” remains an idea. A later request to draft an ADR authorizes
that document alone. Preserve uncertainty if the user never connected the two
subjects. Neither chronological proximity nor a recap establishes intent.

The rolling summary is a session continuation artifact. It is not long-term
memory. Immediately before an assistant checkpoint is generated, read the
current project memory when available, the Host-authorized project pulse, and
`memory.assistantRecent({ sessionId, days, limit })`. The latter returns only
active or waiting daily records from trusted date partitions, grouped by
explicit project metadata and bounded previews. It accepts no project path, so
pathless assistant sessions can still receive the authorized recent memory
view. These previews provide continuation context, not direct personal-profile
evidence. Profile synthesis uses a separate versioned source snapshot. A failed read or reconciliation never blocks the
checkpoint.

Long-term profile records use five extraction and display sections:
`work_learning`, `personal`, `stable_preferences`, `current_focus` and
`recent_activity`. Natural user statements qualify without a request to remember
them. The extraction protocol includes `fact` and optional `profileSection`;
background facts use the first two sections, preferences use `stable_preferences`,
and current-focus/recent-activity facts are session-local. Decisions may use
those dynamic sections but remain global confirmation candidates. Empty sections
stay empty. Host validates kind/section/scope compatibility and copies
section/provenance on confirmation. Legacy top-level candidate arrays are
rejected because they cannot preserve chapter assignment.

Candidates require exact original-user evidence, not archives, worker messages,
tool output or assistant summaries. Unstated event dates remain unknown.
Unfinished tasks remain independent `open_item` entries, without profile sections;
only explicitly unresolved user-requested actions qualify, not old reminders or
assistant suggestions. Global preferences and evidence-checked global facts in
`work_learning` or `personal` save directly during compaction reconciliation.
Users review and edit these records on demand. Non-profile global facts and all
global decisions still require confirmation. Automatic writes keep machine-derived
provenance, never `user-confirmed`; generic saves and existing pending candidates
are unchanged. Host still rejects absent, forged or ineligible original evidence.

Current focus and recent activity use the narrow session-local projection:
`scope=session`, `kind=fact`, with either dynamic section, backed by the
assistant's original user messages. Runtime normalizes dynamic facts into this
lane even if the model labels them global, so they appear in the active profile
without becoming global biography or bypassing evidence validation. User
statements about a project qualify. Authorized project/daily records may
additionally support only project-state dynamics through the versioned
source-reference path below; unversioned worker reports and previews remain
context only.

Profile extraction uses an independent tools-free provider request alongside
continuation compaction, from the same frozen original pre-compaction messages.
It never uses generated summaries or the existing profile as fresh evidence. Bounded extraction
chunks merge candidates before reconciliation; failure is advisory and cancellation
stops both owned requests. Continuation input/cache/chunking/retry/tail behavior
remains unchanged. Chapter-specific topic synthesis omits worker execution logs
and unsupported biography; original conversation can clarify user statements but
cannot turn assistant technical conclusions into user facts.
Independent budgets reserve eight durable candidates, four session focus facts
and four session activity facts (sixteen total), so old todos cannot consume the
activity budget. Deduplication precedes quota selection; unsupported sections stay
empty rather than being invented. The profile query uses `profileSessionId`,
validated against Host assistant identity, to combine active global records with
only that assistant's dynamic session facts. Session ownership follows the stored
scope key, never the mutable source-origin label. Profile items use one short
natural sentence per theme, preserving uncertainty without quoting evidence or
listing technical details. One-off testing instructions are not stable preferences.
The UI renders stored content unchanged, keeps paragraph edit actions, and places
origin, scope, source and timestamps in one default-closed document footer. It
does not label automatic global writes as user-confirmed.

The Host proxy and assistant maintenance policy permit only the session-bound
`memory.compactionReconcile` method needed for this pass. Checkpoints retain safe
aggregate outcomes (saved, unchanged/duplicates, rejected, failed), not raw errors.
Failure continues to be independent of compaction success.

The Host-authoritative `memory.assistantProfileContext` read returns a bounded,
versioned snapshot: existing profile entries are comparison-only; authorized
project/daily records carry source IDs and revisions. Cross-project source reads
require `assistantCrossProjectRead`; without that grant the existing personal
profile remains available but external sources do not. The new read accepts no
arbitrary project path and never scans unrelated private assistant partitions.
The Host caps comparison entries at 16 and sources at 48, sharing a 48,000-byte
serialized-record budget. Sources are active/waiting project memories and daily
records from the last seven local calendar dates. Runtime independently validates
the versioned shape and bounds it to 64 whole records and 48,000 characters, then
fits whole records to the model budget. Omitted records set `truncated`; quotes
are never shortened to fit.

The independent request synthesizes every supported topic under a complete
five-chapter `chapters` object with separate `openItems`. It is not asked to trim
coverage to a write quota. Runtime then validates evidence and chapter/scope,
deduplicates across chunks, and applies the existing 8 durable + 4 focus + 4
activity admission quotas. Unchanged topics may be marked `change: retain` and
are not written again. This transient draft does not introduce another profile
store or destructively replace the existing page.

A candidate may cite `{memoryId, revision}` in `evidenceSource` only for a session
fact in `current_focus` or `recent_activity`. Host independently rechecks current
read permission, active/waiting state, exact source revision and content quote.
Profile-derived, forgotten, revised or other-assistant records are not fresh
evidence. Project progress never establishes a user's identity, background,
preference, ownership or acceptance. Recording timestamps are not event dates.

Only count diagnostics and fixed reason codes are retained: draft topics, raw
candidates, normalized candidates, rejection reasons, source/profile counts and
input truncation. Host write outcomes retain safe aggregate rejection counts;
raw responses, evidence quotes and source contents are not logged.

Missing/failed context reads degrade to original-message extraction. Both
parallel model requests still settle before checkpoint installation: detached
retries, persistent cursors, periodic/24-hour fallback, automatic expiry and
historical supersession are deferred. No timer wakes an idle model, and old
unfinished items do not expire by age.


The shared compaction prompt currently carries forward every named reference.
For the assistant, keep exact references needed for current decisions and
unresolved commitments. Recover incidental examples from authorized history
when needed. This trade-off depends on reliable source retrieval. Preserve
worker compaction, the recent window, retry behavior and active-turn protections.

### Retrieve only the missing information

| Question | Evidence and boundary |
| --- | --- |
| What did we say? | Search the assistant's own conversation. Prefer user matches and recover nearby options, answers and corrections with speaker and time. |
| What do I prefer? | Retrieve relevant approved profile records on demand. Keep them out of worker prompts, tools and handoffs. |
| Where did work stop? | Use a matching dated handoff when permitted. A session directory entry provides metadata only. A worker may have saved no handoff. |
| Has anything changed? | Delegate the missing investigation to an authorized worker through [session collaboration](assistant-reuses-session-collaboration.md). Request a concise finding with scope, date and unresolved issues. |
| What did the assistant arrange? | Check the specific task, receipt or reminder with its owner. A due date passing proves no execution. [Worker feedback](assistant-feedback-clarification.md) alone cannot establish acceptance. |

The existing prompt requires a Git lookup for project progress. Remove that
requirement. Keep repository inspection and logs in the worker context.
Preserve exact workspace selection and [authorization](assistant-git-worktree-authorization.md).
A request to investigate grants no permission to implement a change. If a
material ambiguity remains, clarify before acting.

### Keep coordination bounded

Current status and clock queries can include whole lists. Clipping the next
outbound request still leaves the durable compaction estimate high. Have each
owner return the smallest authorized answer from the outset. Reuse that
bounded exchange on replay. Keep detailed evidence and UI lists at the source.

Routine transitions stay in the task ledger. Select only relevant tasks or a
bounded overview. Preserve requested reports, callbacks and approvals. Retain
an unresolved user decision with its task reference when needed. Retire it
from the recap when resolved. An older success cannot clear a newer blocker.
An instruction to wait must remain enforceable by the task owner independently
of how the assistant remembers it.

### Ownership and scope

Rust Host owns SQLite, source visibility, profile section validation and
reference validation. The runtime selects context within those limits and
only requests bounded Host APIs immediately before compression. Electron Main
routes requests to existing owners. The renderer keeps the chronological
transcript. The proposal preserves project permissions, worker isolation and
existing task and reminder lifecycles. Where personal profiles are supported,
approved `assistant-profile` records remain assistant-only for model access.
The administrative UI retains management access.

Project memory, worker handoffs and dispatch state remain project/task context.
They are never silently re-scoped to global profile memory. The Host continues
to enforce the final scope, permission, source and evidence checks for every
reconciliation candidate.

The first increment needs bounded coordination reads and a new assistant-scoped
Host/runtime history contract. Reuse the existing lexical search and transcript
window reader. Never expose global `search.sessions` or worker transcripts to the
model. Enable selective reference retention only after original exchanges can
be recovered within the authorized session. The current rolling summary alone
cannot restore arbitrary earlier messages.

## Alternatives

- **Classifying each turn as work or chat** adds a routing step and can discard
  the personal context that explains a later technical decision.
- **Always loading the profile and open tasks** exposes unrelated personal
  details and makes every request grow with the workload.
- **Delegating every question** spends a worker turn even when a dated handoff
  answers the question. Workers cannot reconstruct unrecorded user intent.
- **Searching only user messages** loses the options behind “the second one”.
- **Dropping tool messages after every turn** can lose a pending action or a
  failure and complicate provider replay after interruption.

## Consequences

On-demand recall can miss a relevant fact when the model does not realize it
is missing. A directory can reduce that risk but consumes context itself.
Measure missed corrections, rationale recovery, unsupported progress claims,
input size and latency. Evaluate model judgment separately from deterministic
routing and permission checks. Worker checks incur additional latency and cost.

The new reads require contract tests. The five profile sections require a
backward-compatible schema migration; existing records use a read-time mapping
from their `kind` and `status` when no section is stored. Existing sessions
retain their checkpoints. Missing sources remain unknown. Revocation, deletion
or withdrawal invalidates affected derived context. Falling back to the existing
checkpoint path must preserve these restrictions. Keep the assistant prompt,
memory guidance and tool descriptions consistent with this decision.

## Open questions

If repeated compaction still loses essential context, evaluate a bounded
`assistantContextV1` in checkpoint details with source IDs, revision,
visibility and time interpretation. This requires atomic invalidation across
restarts. Evaluate a topic index or semantic retrieval only against measured
lexical misses. Persistent indexes, additional background summarization and
wider transcript access require separate review of cost, retention and consent.
