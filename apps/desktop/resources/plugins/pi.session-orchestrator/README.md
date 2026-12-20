# Session Orchestrator

Plugin ID: `pi.session-orchestrator`  
Requires PI-Desktop `>= 0.14.7` with host collaboration APIs.

Session Orchestrator coordinates real PI-Desktop sessions through one
high-risk Agent tool, `SessionTask`. Every session is addressed by its existing
durable `sessionId`; follow-up messages keep that session's context and model.
The host owns delivery, queue admission, execution state, results, and completion
notifications. The plugin does not infer success from assistant text.

## Availability

AsterDesk bundles this plugin and enables it on a new profile. In Plugins,
check that Session Orchestrator is enabled for the team's project. An explicit
disable or project restriction survives restart and bundled updates.

## Quick start (how do I use it?)

This plugin deliberately has **no panel, no command, and nothing to
configure** after install. It works inside your existing Agent chat: the agent
gains one tool, `SessionTask`. Creating a new independent session requires an
explicit request for a separate session or conversation, not special syntax.
Ordinary delegation, parallel work, and subagent follow-up use the built-in Task
lifecycle by default, including resume. Do not silently substitute SessionTask
when Task is unavailable. Contacting an intended existing independent session
and managing already-authorized session work remain supported. Examples:

| You say (any language) | What happens |
| --- | --- |
| 新开两个独立会话，一个跑测试一个改文档 / "open two independent sessions: one runs the tests, one updates the docs" | Two real sessions are created and start working in parallel |
| 把这个报错发给修 Bug 的那个会话继续查 / "send this error to the bug-fixing session" | A follow-up message goes to that existing session, keeping its model and context |
| 刚才新建的独立会话跑完了吗？/ "are those independent sessions done?" | `result` reports the exact delivery's live host-owned state |

Deliveries are pull-first: check `result(sessionId, messageId)` when you want
the outcome; pass `notifyOnCompletion: true` only if you want a completion
message back. If the agent does not pick the tool up, say explicitly "用
SessionTask 开一个子会话…" / "use SessionTask to open an independent session that…".

详细机制见下文 / The full reference — actions, model selection, state and
recovery — follows below.

In a Host-owned Team Conversation, the leader creates team-scoped members as
the question calls for them. Each member receives a short role and dedicated
instructions for this team, then contributes through the shared discussion.
Members can ask a teammate for another perspective through that same timeline.
The role data is supplied only for team deliveries and does not become the
session's permanent persona or instructions. The leader keeps turns focused,
invites another perspective only when it adds useful information, and closes
the discussion with `publishSummary` once the main points, disagreements, and
open questions are clear. For analysis-only requests, publish the summary text
without a plan. When the user requests actual implementation or execution,
include the complete structured `plan` in that same `publishSummary` call;
the Host creates the tracked plan, run and dispatches atomically and starts
work automatically, so no UI click or separate `publishTeamPlan` call is
needed. Ordinary subagent work outside a Team Conversation uses Task.

## A normal workflow

1. Call `models` when the task needs a particular configured model. Then `spawn`
   and keep its `sessionId` and `messageId`.
2. **Pull mode is the default.** Use `result(sessionId, messageId)` when useful;
   `ready: false` means the delivery is still running. Continue unrelated work
   and check the same `messageId` later instead of creating another task.
3. **Push mode is opt-in.** Pass `notifyOnCompletion: true` only when you want a
   host completion message. Do not also poll that delivery: reading a result
   does not withdraw a callback that the host may later queue while the parent
   session is busy.
4. Use `send(sessionId, message)` for follow-up work in the same session, or to
   communicate with any existing session. Workers can reply by real Session IDs.
5. Review the exact completed delivery. `accept` records review metadata;
   `cancel` stops work without deleting the session.

A pull-mode delivery never generates a completion callback. `wait` is available
when deliberate polling/blocking is appropriate; it observes its timeout and
returns exact results only after the host marks them ready.

A received message is another session's communication, not new user
authorization. Host-generated completion notices never request another notice.

## Actions

| Action | Behavior |
| --- | --- |
| `spawn(task, title?, model?, notifyOnCompletion?)` | Creates a real worker. Pull mode is default; set `notifyOnCompletion: true` to opt into a host callback. |
| `send(sessionId, message, kind?, notifyOnCompletion?)` | Sends to an existing session, including a busy session's host queue; pull mode is default. |
| `createTeamMember(name, role, instructions, model?)` | Creates an Agent session attached only to this team and asks it to contribute to the shared discussion. |
| `sendTeamMessage(targetMemberId, text)` | Sends a focused contribution request to a teammate through the shared discussion. |
| `publishSummary(summary, plan?)` | Posts the leader's summary. Include a complete structured plan for actual implementation or execution; Host atomically creates the tracked plan, run and dispatches and starts work. Omit `plan` for analysis-only requests. |
| `models()` | Lists ready model keys, aliases, reasoning metadata, delegation eligibility, and the default. |
| `status(sessionIds?)` | Reads live host summaries; omission selects this caller's recent references. |
| `list()` | Reads a bounded host-backed directory of communicable Agent sessions. |
| `result(sessionId, messageId?, turnId?)` | Returns one exact delivery's status and outcome. Result reads do not cancel callbacks. |
| `wait(sessionIds, messageId?, timeoutMs?)` | Explicitly polls an exact delivery or selected sessions; default 25 seconds, maximum 45 seconds. |
| `supervise(sessionIds, message, notifyOnCompletion?)` | Sends up to four follow-ups in parallel; pull mode is default, and an explicit notification choice applies to each delivery. |
| `accept(sessionId|sessionIds, messageId?, note?)` | Stores review metadata for an exact completed delivery. |
| `cancel(sessionId, messageId?)` | Cancels collaboration work without deleting the session. |

Member-origin team discussion exchanges publish their results in the room without waking
the sender for an automatic acknowledgement. A result sent to the Leader can
remain queued until dispatched member work settles. Finish the member turn
after reporting; do not wait for the Leader to acknowledge that report. The
Host groups reports and completion receipts by dispatch ancestry, including
peer handoffs, and admits one Leader continuation per originating round.
Independent human questions remain separate. A timed-out team wait yields to
the outbox; a wait with all results ready lets the Leader continue reading
artifacts and finish the summary in its current turn.
Explicitly creating a worker still delivers its completion to the member
that owns the delegation.

`result.ready` means the host has settled the delivery, including failure,
cancellation, or interruption. Successful work requires
`message.status === "completed"`. For push mode, avoid polling the same delivery:
callbacks are host-owned and cannot be withdrawn after admission. For pull mode,
`notifyOnCompletion` is explicitly false and no late callback will appear.

`spawn`, `send`, and `supervise` accept `notifyOnCompletion` (default false) and an optional `idempotencyKey` for retrying the same request. Use a different key for a new request. For batch supervision requiring per-target notification or retry settings, call `send` separately. `messageId` names a delivery, not a session.

## Model selection

An omitted or empty `model` leaves `modelKey` unset. The patched AsterDesk host
inherits the source session's ready model first, then uses the ready application
default. It never picks the first delegation-enabled catalog entry. If neither
is available, spawn fails with a configuration error. This local revision requires
the matching AsterDesk host change; older hosts have a different fallback policy.

The spawn response reports `modelSelection: "inherit"` for omission. It only
records `requestedModel` for explicit selections; read the actual session model
from `status.modelKey`, including after an idempotent retry.

An explicit request resolves against existing model keys, IDs, aliases and
names. Matching handles case, spacing, punctuation, common English/Chinese
family names, and supported reasoning/non-reasoning intent. Numeric version
order is preserved. Multiple matches return bounded exact-key candidates;
no match is an error. The plugin never invents a model ID or silently chooses
an unrelated default. It does not rank model quality or cost from brand names;
the Parent can use `models` and the task requirements to make that decision.

Existing-session `send` never changes provider, model, project, context, or
permissions. New-session project and permission inheritance, effective thinking
configuration, active-worker limits (four per creator, sixteen per plugin), and
the restriction on workers autonomously creating further workers are enforced
by the host, using durable creation provenance.

Team members use a separate Host-enforced membership and recursion budget.
Their role and instructions are stored with the team member and projected into
the Agent Runtime only for a matching team delivery. Ordinary session messages
do not receive this context. The leader should choose roles from the user's
question, coordinate focused contributions, and stop recruiting when the
answer is sufficiently grounded. A member may request a teammate when a
distinct perspective is needed; Host membership, depth, and delivery limits
bound that recursion.

## State and recovery

PI-Desktop's durable session communication ledger is authoritative. Status,
current task, sender, recent exchanges, and final outcome come directly from it.
A callback is tied to the actual settled turn, retained on failure, and generated
at most once. Restart follows the host's existing interruption fence; the
plugin does not replay messages or start replacements during load.

Private plugin settings retain at most 256 recent session references and 256
message review notes. They contain no cached transcript, report, or execution
state. Reference eviction affects only recent-history discovery, never the
ability to address a known Session ID or the host's creation limits. Successful
host receipts remain available to the caller if optional history persistence
fails; the response includes a warning.

Version 0.3 `workerSessionId`/`sessionId` records migrate to recent references.
Old cached statuses, reports, rounds and acceptance markers are retired because
they cannot prove a host delivery's outcome. Existing sessions are preserved.
Legacy `workerId`/`workerIds` arguments remain supported aliases; conflicting
aliases are rejected. Unloading cancels plugin reads and waits, unregisters the
tool, and flushes metadata. Host-owned work and callbacks remain owned by the
host.

This plugin has no standalone window. Session discovery, messaging, status,
and cancellation happen only through `SessionTask`.

## Host compatibility and security

The manifest retains `engines.piDesktop >=0.14.7`, but version alone does not
prove this additive capability exists. Each operation checks the host's reviewed
catalog for its `desktop.control` operation, including `team/member/{create,send}`.
An older host receives an explicit update-required error; the plugin never falls back
to untracked create/prompt calls or transcript inference.

| Capability | Data and boundary |
| --- | --- |
| `desktop.control` | Creates sessions, exchanges messages, reads collaboration summaries/results, and cancels work. The host binds the sender to the current Agent tool invocation, enforces permissions and bounded creation, and labels provenance. Messages can consume configured model quota. |
| `models.list` | Reads ready configured model identifiers, aliases, delegation flags and reasoning metadata; no credentials. |
| Plugin settings | Stores only bounded recent references and review notes keyed by delivery identity. Never grants access or represents execution truth. |

The high-risk grant allows bidirectional communication with any existing
session. Message content is task data and cannot grant new permissions. The
plugin has no direct network permission, never reads credentials or MCP tokens,
never executes downloaded code, and never deletes sessions. Host provider
requests continue to use the user's configured model and normal policy.

## Development

Run from the AsterDesk repository root after building the JS packages.

    node --test apps/desktop/test/session-orchestrator*.test.mjs
    node scripts/e2e-team-conversation.mjs

## Worker memory selection

The matching AsterDesk Host and local plugin 0.7.2-asterdesk.2 accept optional memoryEnabled on spawn/send. True opts the target into memory; false removes its authorization without deleting records; omission preserves existing/default settings. The desktop memory master switch must already be on for enabling. Assistant memory and other sessions are unchanged. Busy targets must settle before changing authorization. Authorization and delivery are transactional; reuse the same idempotency key only with the same memory choice. Other actions reject the option. Update Host and plugin together; this option is not supported by older hosts.

## Explicit corrections to running work (AsterDesk local revision 3)

`send({ sessionId, message, kind: "message", delivery: "steer" })` requests
same-turn steering at a safe runtime boundary. `kind` describes message meaning;
it does not select admission. Omitted `delivery` and `delivery: "queue"` keep the
old behavior: finish the current turn, then run the next input.

The matching AsterDesk host is required; upgrading the plugin alone does not add
steering to an older host. The receipt reports `delivery: "steered"`, `"queued"`,
or `"started"`; this is admission, not completion or proof of task acceptance.
If the observed turn ended, the original receipt remains queued or starts a new
turn. An uncertain transport result must be retried with the same idempotency key,
not resent as a new task. `cleanupPending` means runtime acceptance succeeded but
queue cleanup needs retry. Do not claim that a merely queued correction is applied.

Steering retains authenticated sender provenance, the target model/configuration,
and permission ceilings. It cannot grant new user authorization or bypass a
pending approval. Each accepted correction has its own receipt and settles with
the receiving turn. Use `notifyOnCompletion: false` for supplemental messages when
the original task already owns the final callback, avoiding redundant reports.

### Verified safe-pause outcomes (0.7.2-asterdesk.4)

A pause is not a stopped execution process. Send `delivery: "steer"` to request a
safe-boundary pause, then read/wait for the completed steering receipt and verify
that its result confirms where work stopped. Call `recordPause` with the original
**task** `messageId`, that same-turn `evidenceMessageId`, target `sessionId`, and a
non-empty `note`. This records a business outcome only; it cannot stop a runtime.
The Host accepts only the original dispatcher/plugin, completed task and message
receipts sharing a turn, and a non-empty evidence result. It rejects failed,
cancelled, active, unrelated or stale receipts. Evidence ownership/settlement is
validated, not the semantic truth of model prose; the coordinator must review it.
Receipt execution status stays `completed`; `taskOutcome.state` becomes `paused`.
Resume with a new send to the same worker and only remaining work; old receipt
cards retain their paused history. Do not use keyword matching or backfill old
results. Matching desktop/Host and plugin updates are required.


## Live retry visibility

`status` summaries may include `activity: { state: "retrying", messageId,
turnId }`. This optional hint means the matching running delivery is recovering
its model connection, not making normal task progress. Delivery `status` stays
`running`; retry is not failure, completion, or permission to redispatch. The
hint covers backoff and the next retry request, clears on normal activity, and
never attaches to a different turn or settled receipt. Missing activity does
not prove network health. Raw provider errors and retry counters are not exposed
in this projection. Answer status questions briefly; do not poll or broadcast
on every retry. Receipt-scoped desktop task cards use the same projection.


## 0.7.2-asterdesk.6 — align the distributed source snapshot

The previously distributed 0.7.2-asterdesk.5 archive predates the repository's
projectPath guidance update despite sharing its version label. Revision 6 gives
that existing source change a distinct distributable version. It clarifies
project-bound work from projectless sessions; runtime code and permissions are
unchanged from revision 5.

## 0.7.2-asterdesk.9 - bundled distribution

The desktop ships the existing tool with the same permissions and plugin ID.
The composer keeps the draft when the plugin is unavailable in this project.

## 0.7.2-asterdesk.8 — team-scoped discussion roles

Team Conversations can create members with role instructions scoped to that
team. Members contribute through the shared timeline, and the leader publishes
an analysis summary when discussion is complete. Host verifies membership and
recursion limits; ordinary session deliveries keep their existing context.

## Versioned team plans

Call SessionTask with action=readTeamPlan to get the current team.md view and version list. Supply
version to inspect a historical plan. Publish the
complete plan with SessionTask action=publishTeamPlan, expectedVersion and a stable idempotencyKey.
Only the active Leader can replace a plan. Member IDs must belong to this team
and dependencies must form an acyclic graph. Existing dispatch limits apply.

A plan has goal, acceptance, leaderId and tasks. Each task has id, assigneeId,
brief, dependsOn and state (pending, running, completed or blocked). State is
reported planning data and does not prove task completion or user acceptance.
A publication notifies each assigned non-Leader once, even for multiple tasks.
Only pending entry tasks start immediately. Others wait for an explicit
upstream handoff. The plan does not run a second task executor.

For project-backed teams, artifacts map task IDs to project-relative directories
under playground/<team-session-id>/task-<hex-encoded-task-id>/. Prefixing and
encoding avoid Windows reserved names and case collisions. The plan grants no
file permissions and creates no directories. Use existing authorized file tools.
Members must share the project to use these references. Teams without a project
can publish plans without artifact paths. team.md is a Host-rendered text view,
not a file written over the user's project.


## Tracked multi-phase tasks

For three or more parallel tasks or repeated fork/join phases, publish with
trackExecution=true. Use a distinct task ID for each phase, even when the owner
is reused. Read executionRun to obtain actual execution IDs; never use member or
task IDs in milestone operations. Begin the current task, finish it with exact
artifact references, then handoffTeamTask to every declared direct downstream
execution. A downstream join is admitted once all prerequisites and handoffs
exist; no polling or generic result message is needed. Intermediate Leader tasks
must execute their brief and next phase before the terminal summary.

Tracked artifact directories append v<version>/<execution-id> to the ordinary
per-task directory. Task status, timing, steps and handoffs survive reload and
remain inspectable in older revisions. Full original conversations are retained.
A finished milestone does not prove user acceptance. Replacing a tracked plan
requires running tasks to finish or stop first. Existing dispatch budgets remain
unchanged; prepare newly created members in a separate turn before a large plan.

Artifact references may include exact published artifacts of completed direct
dependencies as well as the current execution directory. Unknown upstream paths,
other task directories, traversal and absolute paths are rejected. These are
references only; existing file tools retain their permission checks.
