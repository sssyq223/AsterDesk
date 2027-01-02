# 02. Agent Runtime

## Trusted owner input provenance

Direct desktop main-window input and authenticated remote owner input may use
`session.appendOwnerUserMessage` to atomically persist a new user row and a
host-owned source receipt. Generic/plugin appends, automation, collaboration,
history replay and slash-command expansion do not create receipts. The origin
is not a `UiMessage` field and serialized input cannot grant it. Retries never
backfill a receipt for an existing row. Receipts are bound to the durable
session, turn and message content; changed/deleted history cannot transfer them.
`session.listOwnerInputs` is a bounded private incremental identity read, not an
extraction or delivery authorization. Existing databases start with no historical
receipts. No model request, memory write or proactive message is enabled by this
foundation. See [the source provenance ADR](../../adr/assistant-owner-input-provenance.md).
## 1. Goal

Applied decisions: **D002/D003/D008/D158/D189/D190/D193/D194/D278/D378**.


Wrap pi into a product runtime that desktop layers can consume safely.

Core packages:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-agent-core`

## 2. Runtime placement

Agent loop runs in a **Node/TypeScript pi sidecar**, not in renderer.

```text
packages/agent-runtime/*
apps/desktop/electron/* (supervisor)
crates/host-core (tool execution + permissions)
```

## 3. Core objects

### 3.1 PiRuntime (Node)
- init models/providers
- create Agent
- bind tool bridge
- subscribe/normalize pi events

### 3.2 AgentHostFacade (Electron main)
- session routing
- process supervision
- IPC translation

### 3.3 Host Tool Bridge (Rust)
- receives tool call requests
- applies permission policy
- executes builtin/plugin tools
- returns normalized tool results

## 4. Runtime API (package-level)

```ts
interface AgentRuntime {
 prompt(input: PromptInput): Promise<{ turnId: string }>
 steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage, options?: { yield?: boolean }): { accepted: boolean; turnId: string }
 requestGracefulStop(): { requested: boolean }
 abort(turnId?: string): Promise<void>
 getStatus(): RuntimeStatus
 dispose(): Promise<void>
 subscribe(handler: (event: NormalizedAgentEvent) => void): () => void
}
```

`requestGracefulStop()` closes Task admission immediately while allowing the
current parent assistant response and atomic tool batch to finish. At that
boundary it stops the parent run through the same path as immediate Stop,
without aborting background delegates that already started. A stopped parent
pauses automatic report wakeups; finished reports stay pending until the next
real user message in the same session. If the parent is already suspended on
delegates, cancellation starts immediately. An idle runtime returns
`{ requested: false }`; `abort()` remains the immediate cancellation path.
A resumed parent phase owns its own terminal events: held ends from an earlier
delegation suspension are consumed when execution resumes. Stop publishes each
parent terminal event once, after current parent tools finish cleanup.

### 4.0 Active-turn steering

`steer` validates the current turn identity before changing any state, then
queues user input through pi-agent-core's native steering queue in `all` mode.
The current provider request and any started tool batch return first; all
accepted input is included at the next model-request boundary within the same
durable turn. A live provider request is not rewritten or aborted. Main owns
attachment validation and transcript persistence as for ordinary prompts.

Queued input retains its renderer message id when pi consumes it, including
when another input arrives before the initial user message has been consumed.
An admission after pi's last queue poll suppresses the terminal event and
continues once pi has released the run, with the same turn identity and without
a second public `agent_start`. Existing context/provider recovery takes
precedence over that continuation. Steering also wakes a parent that is idle
waiting for background delegates; it does not cancel those delegates.

At run completion and again after Pi becomes idle, steering continuation
requires a pending desktop message in Pi's next queue selection. If Pi has
cleared the queue, preserve accepted messages in history once, in receipt
order, without starting a request or consuming unrelated follow-ups.

Root Bash releases its wait only for steering that carries an explicit yield
(`options.yield`); ordinary steering keeps the wait and is consumed after the
tool batch returns. Explicit TaskWait releases on any accepted steering. Either
way the check includes input admitted just before a wait is registered.
TaskWait returns
`status: interrupted` / `reason: user_message` with actual child statuses;
children continue running. Bash returns a running `taskId` without cancelling
or relaunching the command. `Bash({action: wait|status|stop, taskId})` collects,
queries or stops that same runtime-owned task. Re-waits are bounded to ten
seconds and also wake on an explicit yield. Original host timeout and permission checks
remain authoritative. Up to 32 records are retained; only settled records can
be evicted. Handles are scoped to this runtime, do not survive replacement, and
are not OS PIDs. Unknown handles must not trigger automatic re-execution.
Explicit Stop, fatal parent failure and disposal cancel remaining foreground
commands; normal turn completion does not. Process remains the separate
host-lifetime service facility. Other tools/provider requests are unchanged.

Abort, graceful stop, fatal errors and terminal settlement close admission.
Accepted but unconsumed input remains transcript/context history and is removed
from pi's steering queue so it cannot execute independently on a later turn.
An ordinary follow-up stays in the separate Host-owned FIFO until durable turn
finalization. A steering failure must not terminate the active run.

### 4.0.1 Active-turn model selection

`queueModelSelection` accepts a monotonically versioned model/thinking binding
for the exact live turn. pi-agent-core `prepareRequest` consumes the latest
pending binding only at a normal request boundary. One logical request retains
its model, auth, endpoint, headers and options through transport retries and
outer `agent.continue` recovery. Neither staging nor preparation aborts a stream
or a started tool batch. Tool results remain in the same durable conversation.

Preparation rebuilds target tools/context and checks its context window before
adapter dispatch. The post-tool gate previews the queued target before applying
the old model's context limit; a larger target must not be blocked by an old-model
checkpoint failure. A smaller target still requires a fitting checkpoint.
Failure restores the previous effective binding and reports a failed delivery
without reverting the durable preference. Successful dispatch
reports applied; terminal settlement clears pending delivery without generating
another request. Compaction/cache/prediction requests and existing subagents
retain their separate bindings; their credential grants live until cleanup.

### 4.1 Session title summarization

The renderer applies a short first-prompt fallback immediately so sending a
prompt never waits on title generation. As soon as the initial prompt is
accepted, the renderer starts `session/summarizeTitle` in parallel with the
main turn. Electron main resolves the session's effective provider/model and
invokes the runtime's `summarizeSessionTitle` one-shot path with thinking
disabled. The runtime supplies the initial user prompt, returns only sanitized
title text, and treats an empty/failing completion as a non-fatal result. The
renderer persists a successful title through the existing `session.rename`
path. An in-flight guard deduplicates the request; `agent_end` is a retry point
if the submission-time request failed and may add the first assistant reply.

The renderer also persists a `manualTitle` marker in its local session metadata.
Automatic summarization is skipped for that marker and for any persisted title
that is neither a recognized default nor the deterministic first-prompt
fallback, which protects manual and already-summarized titles after restart.
No host RPC or storage schema change is required.

### 4.2 Provider-native assistant replay (UP-13)

Assistant transcript rows may carry versioned `providerReplay` metadata in
addition to their ordinary display text and reasoning. The runtime captures
provider-native content blocks, order and replay signatures; the Host preserves
that metadata in an additive canonical transcript block. Existing records without
it remain readable, with no database migration or transcript schema bump.

Main-session reconstruction and explicit Task resume share the same validation
and replay rules. Replay requires a matching provider, API and model identity,
valid bounded metadata, and agreement with the durable assistant and tool rows.
Invalid, stale or incompatible metadata falls back to the existing history
projection; signatures are never invented or copied across models. Tool calls
must not be duplicated or re-executed merely because a session was restored.
Provider-specific metadata is not display content and must not replace the
canonical text, tool results or raw history. Compaction policies, retained-tail
selection, cancellation and child ownership remain unchanged.

### 4.3 Tool-call identity and history pairing (UP-14)

A provider call ID is not a globally unique execution identity. A later model
response may legitimately reuse it, including with the same arguments. Each new
execution must remain independently observable and must not overwrite an older
tool row. Duplicate delivery within one response must not repeat a side effect.
Main sessions and delegated runs share the same identity and recovery rules.

Model-history projection keeps each call adjacent to exactly one matching result,
removes duplicate snapshots and orphan results, and distinguishes a still-open
call from a later execution reusing its ID. Responses composite IDs are paired
by their wire call ID, not by arbitrary overlap with the item-ID component.
Repairs do not rewrite canonical user history or invent provider signatures;
valid source-bound replay metadata and original block order remain intact.
Malformed calls must produce an observable, bounded failure rather than execute
invented arguments or corrupt subsequent requests. Restart, explicit Task resume
and compaction must preserve these invariants without replaying completed tools.

## 5. Prompt flow

1. load the durable session and reject a missing session
2. resolve that session's mode/provider/model and project binding (app/current
   workspace defaults are legacy fallback only)
3. resolve the complete models.dev metadata record for the exact provider/API
   URL and model and clamp the durable session thinking level to its nearest
   supported value; an ID absent from the snapshot uses the explicit generic
   fallback
4. validate model/secret availability
5. reject if session busy; the renderer queues a user-facing next prompt and
   does not call this path until the current session reaches `agent_end`
6. validate structured attachments at Electron main's session-bound path
   boundary, persist image bytes by SHA-256, and retain only attachment refs in
   the durable user message. Only an image that is within the 10 MB inline
   bound for a vision model is read into memory; larger images use streamed
   hashing/copying and the existing safe path fallback
7. snapshot the effective shell ID and dialect for the turn
8. start pi turn with the resolved session configuration and effective
   thinking level; HTTP 429 setup and stream failures use the runtime-owned
   silent twenty-retry budget, while other transient transport/provider failures
   share a runtime-owned bounded twenty-retry budget across the setup and stream
   phases (D127, D186, D245, D258, D378)
9. stream normalized answer and thinking events to UI
10. on tool calls, delegate to Rust host bridge with the durable `sessionId`;
    host resolves the session-bound workspace root
11. if pi finishes a message with `stopReason: "error"`, finalize any partial
    assistant bubble with a structured `UiMessage.error`, persist it in the
    transcript, and emit a normalized lifecycle `error` event carrying the
    same provider `AppError`; even a failure with no answer text remains a
    visible assistant error message
12. finalize and persist successful answer/thinking blocks independently

While an active turn has no new transcript row, the runtime emits a normalized
`status` event that names the quiet interval: `waiting-model` from initial prompt
preparation through the first provider response, with one continuous clock
across request dispatch (`starting` is a legacy alias),
`preparing` after a tool batch and before the next request,
`compacting` during a context checkpoint, `recovering` during a silent-turn
re-run, `retrying` during a bounded provider backoff, and `waiting-subagents`
while the parent waits for delegated work. Its count and latest child actions
include all running delegations in the session, even when `TaskWait` explicitly
waits for a subset; completion still uses only the selected targets. The renderer
keeps the phase scoped to the session and clears it when assistant or tool
activity starts, or when the turn
terminates. This is observability only; it does not add a second agent loop or
a completion percentage.

The runtime constructs exactly one pi `Agent` per durable session. Plan does
not select a second model, planner service, permission implementation, or
runtime. The same Agent changes its planning state and tool registry after a
host-confirmed transition.

### 5b.1 Unified execution workflow

Root Agent sessions expose Read, Glob and Grep exclusively through read-only
`exec`, including single operations. Independent reads/searches share one
script with Promise.all or Promise.allSettled. ToolSearch cannot activate
direct root read/search entries. Ordinary Agent delegates retain their granted
direct tools and may batch eligible reads with exec. Plan/Goal negotiation,
coordinators and private expert roles keep their existing restrictions.

There is one execution workflow with line-anchored Edit and Read. The runtime
does not register PatchEdit or ReadContext. Saved app settings and subagent
frontmatter may retain behaviorMode values for compatibility; neither safe nor
fast changes prompts, tools, grants or root runtime reuse. The settings page,
subagent editor and message metadata expose no behavior selector or badge.
The separate OpenAI /fast session service-tier switch is unaffected.

Parents and delegates scope exploration to relevant symbols, dependencies and
tests, stop when evidence is sufficient, and group related file changes when
practical. Verification begins with relevant checks and expands for affected
dependencies, material risks or failures. Changed ranges are reread when
complexity or uncertainty warrants it. Avoid repeated broad surveys or reviews
without new evidence; at most one optional review pass is suggested unless
requested. Host tag/provenance, permission, path, timeout, locking and mutation
failure guards remain authoritative.

Ordinary parents briefly state the goal once at task start. During long work
they give concise updates at meaningful milestones or after about one minute
of silence. Material failures and actionable blockers are reported promptly.
Tool-call counting is removed. Completion reports state outcomes, actual or
skipped verification, and unresolved issues. This is prompt guidance.
Delegates do not receive parent-facing collaboration cadence.

Operational rules survive custom personas and prompt recomposition. Tool-call
syntax and exec guidance each have one owner. Task routing is composed once for ordinary parents, including when Task is
unavailable, so independent sessions still require explicit user intent. Task progress,
resume context, memory and project instructions retain their existing contracts.
See [Unified agent workflow](../../adr/unified-agent-workflow.md).

Delegation guidance is composed only when subagents are enabled and definitions
exist, including on prompt recomposition. The default is one owner completing
small, bounded tasks directly. Task is appropriate for an explicit user request,
clear independent parallel benefit, substantial parent context savings, or risk
warranting independent review. Multi-file work alone is insufficient, and
non-trivial changes do not require an automatic review phase. Continue useful
independent work while delegates run, converge only when results are needed,
and verify integration points or unresolved risks rather than repeating a full
investigation or review. The Task description uses this same benefit threshold.

### 5d. Bounded provider recovery and diagnostics (D186, D245, D259, D378, ADR 0091, ADR 0128, ADR 0206)

Provider request setup and stream delivery are separate failure phases, but
HTTP 429 handling is one logical-turn policy. pi-ai's nested adapter retry is
disabled for this path so the runtime can share one budget across both phases.

`PROVIDER_RATE_LIMITED` receives at most twenty consecutive retries after the
initial attempt, for twenty-one provider attempts total. The counter resets
after every successful assistant response, including a tool-use response, so
separate model requests in a long autonomous task cannot exhaust one another's
budget. A setup 429 is retried inside the
provider stream adapter. A mid-stream 429 removes the failed assistant from
the next model context and calls `continue()` in the same turn. Both phases
claim the same counter, so a setup 429 followed by a stream 429 cannot reset or
multiply the budget. The captured response status is applied before classifying
the provider message in both phases, so a generic 429 body still enters the
429 budget while known non-retryable classifications remain terminal. The main
session and builtin subagents use the same controller and policy.

429 retries are silent at the transcript lifecycle: no intermediate assistant
error, lifecycle `error`, `turn_end`, `agent_end`, or duplicate assistant
bubble reaches the UI. A normalized `status` event identifies the retry
backoff so the user can tell that the turn is still active. The visible
assistant message id is reused when a retry starts, replacing any partial
content in one bubble. End events are emitted once by the final successful or
exhausted attempt. An abort during the wait cancels the timer and prevents the
next provider request.

The delay follows the OpenCode-style order `retry-after-ms`, `retry-after`
seconds, `retry-after` HTTP-date, then exponential backoff. The fallback starts
at 2 seconds and grows exponentially with up to 25% positive jitter; every
server or calculated value is capped at 30 seconds. The runtime captures the
failed response status and headers from fetch because pi-ai's ordinary response
callback only covers an established response.

Non-429 transient failures share their own bounded logical-turn budget of twenty
retries after the initial attempt, for twenty-one provider attempts total. The budget
is shared by request setup and stream delivery, so a fault that moves between
phases cannot reset or multiply it, and it is separate from the 429 budget. It
admits exactly `NETWORK_ERROR`, `TIMEOUT`, `STREAM_FAILED`, and retryable
`PROVIDER_ERROR` — including a gateway `502`/`503`/`504` that arrives before
headers or mid-stream. Authentication, model-selection, malformed-request,
context, and other non-retryable errors do not enter either provider replay
path, and a non-retryable `PROVIDER_REQUEST_INVALID` from a malformed 400/422 request
stays terminal.

Before surfacing a pre-stream `PROVIDER_REQUEST_INVALID` for HTTP 400/422 whose message
ends in `(no body)`, the runtime makes at most one silent repair attempt with
the generated output-limit fields removed: `max_tokens`,
`max_completion_tokens`, and `max_output_tokens`. This repair does not consume
the transient retry budget or add backoff, and the caller's `onPayload` rewrite
remains active. A second opaque failure is terminal, and an abort before the
repair starts prevents the repair request.

The non-429 delay honors the server first: `retry-after-ms`, `retry-after`
seconds, then `retry-after` HTTP-date, capped at 8 seconds. Captured headers are
retained for every status that can carry a usable delay (429, 408, 409, and
5xx), not for 429 alone. Without a usable header the wait is a plain doubling
schedule of 1, 2, 4, then remains at the 8-second cap for later retries. The
schedule is identical in the request and stream phases so a fault that moves
between them keeps one predictable rhythm. It is deterministic — no jitter —
because it paces one failed request rather than a synchronized rate-limit burst.
A server-stated delay wins outright, including one shorter than the scheduled
wait.

Only the failed request is replayed. The session, its transcript, and its tool
state are untouched: the failed assistant is removed from the next model context
and the same visible message id is reused, so a retry never restarts the turn or
re-runs a completed tool call.
Each retry is abortable and reports its current backoff through the normalized
status event. The `retrying` activity carries the classified error code, the
bounded/redacted provider message, and the HTTP status when known. The main
session, builtin subagents, and one-shot composer enhancement use the same
codes, budget size, and precedence.

When the retry budget is exhausted, the final assistant error and lifecycle
`error` are emitted once. Provider failures carry bounded diagnostics in
`AppError.details` when available: `phase` (`request` or `stream`),
`providerStatus`, `providerCode`, `providerWaitMs`, `streamMs`,
`retryAttempt`, the network diagnosis (`networkCategory`, `networkCode`,
`networkSyscall`, `networkHost`, `networkRoute`) and the request correlation
(`requestMessages`, `requestBytes`, `compactionGeneration`). For a persistent
429 or non-429 transient failure,
`retryAttempt` is `20`. Credentials and unrestricted response bodies never
enter the event or log. The active-turn status shows the remaining backoff and
the retry budget as `Retrying in 0s · attempt 19/20` in English.

Each retry builds a new request, stream, and `AbortController`; the one piece of
state a retry shares is the process-wide undici dispatcher. When the same origin
fails twice in a row without any response and no fresh attempt reaches it, the
transport is rebuilt once (throttled to one rebuild every 30 seconds, never for
`dns`) before the next attempt, so the retry does not replay into a pool whose
connection is already dead. The rebuild installs the replacement before closing
the previous dispatcher and closes it gracefully, and it reproduces the
configured route, so another session's in-flight request finishes on the pool it
started on and a proxy is never silently dropped.

### 5e. Silent-turn recovery

An ordinary turn that ends with no tool call and no visible assistant text is invisible
to the user: reasoning is never rendered, so a conclusion written only there
did not arrive. 15 of 255 recorded sessions ended a turn that way, and the
user's only recourse was typing "继续".

The runtime detects it at `message_end`: the stop was neither an error nor an
abort, the message requested no tools (no `toolCall` content part), and the
visible text is blank after trimming. Reasoning content does not exempt a turn
— a thinking-only turn is exactly the case that needs recovery.

Recovery mirrors §5d and is bounded the same way: at most one re-run per run.
The silent assistant is dropped from the model context (`continue()`
refuses a transcript ending in an assistant message, and an empty one is not
worth resending), a short no-output instruction is appended to the system
prompt for that one continuation, and the bubble id is reused so a recovered
turn leaves no empty row behind. The silent attempt's `turn_end` and
`agent_end` are suppressed; the re-run emits the single terminal lifecycle.

Recovery is armed inside `message_end` and carried out once the loop is idle,
so it belongs to every entry point that drives the loop — a user prompt and an
approved plan or goal execution alike. Each entry point clears the recovery
state before it starts and runs the pending recovery after `waitForIdle`,
through one shared implementation of each half. The shared drain also handles
recoveries armed by a recovery attempt before it returns, so a chained failure
cannot leave lifecycle suppression active with no recovery or terminal event.
Skipping either half ends the run with its lifecycle still suppressed and no
recovery attempted, which reaches the user as a session that stopped mid-work
with no error and no retry action. §5d overflow and provider-stream retry ride
the same contract, and a suppression flag left behind would swallow the
*next* run's terminal events.

The one-shot instruction rides on the agent's system prompt rather than the
`prepareNextTurn` hook, because that hook only shapes turns inside a live run
and this run has already ended. It is removed afterwards unless a path-scoped
instruction reload rewrote the prompt meanwhile, in which case the newer
rebuild wins.

If the re-run is silent too, the turn ends as a visible assistant error with
retriable `EMPTY_MODEL_RESPONSE`, which gives the transcript its normal retry
action. No empty assistant message is persisted in either case.

A Host-ledger completion notice (ADR 0239, D446) is the narrow exception:
its prompt already permits no acknowledgement. Main resolves the queued message
by ID, verifies its target session, and constructs provenance from the ledger.
The runtime accepts silence only for `kind: completion` targeting the current
session with nonempty message and reply-to IDs. A silent notice reply emits its
normal completed message and terminal lifecycle without a recovery request or
`EMPTY_MODEL_RESPONSE`. Provider errors and aborts retain their normal handling,
and a provider retry of the same attempt keeps the exception. The original
task/result is not rewritten, and completion notices never request another
callback.

The exception covers exactly the notice's own reply: the first settled
assistant response of the run spends it, whether that response is silent,
textual, or a tool batch. A reply that follows tool results is therefore
ordinary work under this section, and the exception is revoked as soon as an
accepted steering message enters the model context, so a reply to the user
keeps its full re-run and error path. Every new run recomputes it from the
prompt's provenance. Ordinary user input, task/message deliveries, copied
source framing, and restored history cannot enable it.

An accepted silent reply is still not worth resending. Main persists it as an
empty completed row (the transcript hides it and the host stores no text), but
the runtime keeps it out of its entries and out of pi's transcript state, and
the context projection drops any assistant with no content blocks, exactly as
a restored transcript already did. The next provider request therefore carries
no empty assistant message.

Decision D193 and D446 (ADR 0239 amendment); see E2E-146 and
E2E-SESSION-completion-notice-allows-silence.

### 5e.1. Progress-only recovery for approved Plan/Goal execution

An approved Plan or Goal can still stop after a visible progress update when
the model puts its narration in a text-only assistant message and emits the
tool call in a later message. Ordinary Agent prompts do not use this recovery.
The runtime only arms it for a successful, non-aborted message with no tool
call whose visible text has a clear forward-looking action signal such as
"Writing the remaining note" or "the next step is ...". A normal completion
report such as "Implemented the approved plan" is terminal and is not nudged.

The recovery is bounded to one attempt per approved execution. The progress
text remains in the current assistant bubble, while its assistant message is
removed from model context before `continue()` so the provider never receives
an invalid assistant-to-assistant transcript. The first attempt's
`agent_start`, `turn_start`, `turn_end`, and `agent_end` are suppressed; the
continuation reuses the same bubble id and emits the single terminal lifecycle.
The progress nudge is attached to the system prompt for that continuation and
removed afterwards. If the continuation produces a tool call, the normal
autonomous loop proceeds; if it produces another text-only response, that
response is terminal and cannot trigger a second progress nudge. A silent
recovery that already ran in the same execution also prevents the recovered
final report from being misclassified as progress.

See E2E-146a.

### 5e.2. Evidence-gated completion for approved Goal execution

An approved Goal is not complete when the model emits a final-looking text
message. During the autonomous execution the runtime exposes the internal
`CompleteGoal` tool. The model must call it as the only tool in its assistant
batch with every approved acceptance criterion listed, each marked `met`, and
non-empty concrete evidence, plus a summary. Invalid or incomplete audits are
returned as tool errors and do not release the execution.

If a Goal produces a successful text-only assistant message without an
accepted audit, the runtime keeps the same assistant bubble open, removes the
assistant message before the next provider request, and continues with a Goal-
specific nudge. Before each continuation boundary the runtime records a
Host-owned `goal_progress` checkpoint containing the execution id, attempt,
turn id, outcome, and a bounded recovery snapshot. A new sidecar restores the
durable continuation count before issuing another provider request, so a
restart cannot reset the safety budget. It then claims the same attempt through
the Host; the claim is compare-and-set and idempotent for the owning turn, so
two concurrent sidecars cannot both call `continue()`. This lifecycle continuation is bounded
to eight turns; three consecutive text-only boundaries without forward
progress also stop the run. When
the bound is exhausted, the runtime emits `GOAL_COMPLETION_REQUIRED` and the
execution is interrupted rather than being recorded as completed. The main
process also performs a defensive check: an approved Goal execution can only
finish as `completed` after a successful `CompleteGoal` tool result has been
observed.

This rule is independent of provider retry, context compaction, and silent-
turn recovery; those policies are not used as Goal completion evidence.

### 5.1 Context checkpoint protection (D158/D203, ADR 0030/0049/0061/0064)

The complete visible transcript and the model context are separate views of
the same session. A durable checkpoint summarizes older model context while
the renderer continues to show every original user, assistant, and tool row.

AsterDesk owns the runtime implementations of `convertToLlm`, `estimateContextTokens`,
`prepareCompaction`, and `compact` primitives, and applies the same session
context projection pi used to export as `buildSessionContext` (slice from the
newest compaction, then `compactionSummary` before the retained tail). pi 0.85
moved that helper off the public package export and made the remaining
internal builder async for custom-entry projectors; the desktop runtime keeps
a synchronous local copy because it synthesizes only message and compaction
entries. The desktop runtime owns when they run and how the result crosses the
Rust storage boundary; OpenCode DCP is an AGPL-3.0 behavioral reference only,
not a linked or copied dependency.

Compaction follows Codex's window limits and rollover shape (ADR 0064, D459):
the automatic hard boundary is 90% of the model context window, the model can
request it through `new_context`, and every installed compaction adds a
transcript row and raises one warning toast. AsterDesk additionally prepares
the summary off the critical path at 80% of the raw window, capped at 95% of the
hard budget for small windows with a large minimum reserve.

pi 0.84.4+ invokes `prepareNextTurn` only when the loop will start another
assistant turn in the same run — including between a completed tool batch and
the follow-up model request. A new user prompt still compacts before its first
provider request through `automaticCompactionNeeded` in `prompt()`.
For personal assistant compaction, the runtime performs two independent bounded
Host reads: `memory.assistantProjectPulse` only when a normalized project path
is present, and `memory.assistantRecent({ sessionId, days: 7, limit: 30 })` for
trusted active/waiting daily memory. The recent read is session-authorized and
requires no project path, so pathless assistant sessions retain authorized
recent memory. Scheduled task and run listings are not compaction sources.
Either read may fail without blocking checkpoint generation; successful sources
are serialized under `projectPulse` and `recentMemory` within the 24,000
character context budget.

For every pi loop turn:

1. pi emits and awaits `turn_end` after the assistant message and all tool
   results for that turn are complete
2. AsterDesk rebuilds the context from the full transcript plus the newest
   valid checkpoint and estimates the next request budget
3. install a ready checkpoint at the next safe provider boundary, including
   below the hard limit. Keep later messages after its original anchor.
4. at the durable hard limit or on a model request, wait for pending work
   and compact synchronously if installation or recovery does not suffice.
   New-prompt preflight uses the same wait policy and includes the incoming
   user message in its budget. Ordinary continuation never shortens historical
   tool results or removes thinking blocks to bypass the boundary. The estimate
   also includes the live system/tool journal so small windows reach compaction
   before the final provider guard rejects them. In the summary family,
   generation is mandatory; the runtime preflights the summary input against
   the model window and splits an oversized range into bounded rolling summary
   requests. An automatic summary failure first attempts a deterministic
   retained-window checkpoint, while manual compaction still reports
   `CONTEXT_COMPACTION_FAILED`
5. successful generation or deterministic recovery first appends the
   checkpoint through host-core, then installs its summary plus the applicable
   retained tail as the runtime context for the next provider request; a
   hard-boundary checkpoint is re-estimated before it is persisted and again
   before continuation, and cannot authorize the next request unless it is
   below the hard budget

Trusted extensions can veto both background and foreground generation via
`session_before_compact`. A veto does not install a checkpoint or count as
manual or overflow recovery. For threshold compaction only, the vetoing
extension may instead supply the final, nonempty `context` replacement for each
request in the turn, including tool follow-ups. Check its estimated content
against the hard budget independently of previous provider usage. Missing,
failed, conflicting or over-budget projections block the request. Never
persist this replacement. Reapplying the same effective compaction settings
preserves pending and ready background checkpoints.

Checkpoint generation and installation are separate operations.
`buildCheckpoint` runs the preparation, budget preflight, and summary request
without persisting anything or changing the active checkpoint; installation
re-estimates, appends through host-core, updates the active checkpoint, and
emits `compaction_end`. The blocking path composes the two back to back. A
failed background build emits one failure event. Each recoverable failure
allows another attempt only after both transcript growth since that attempt
and a 5s, 10s or 20s delay, for at most three retries. Retries keep the first
snapshot, request prefix, retention mode and checkpoint anchor. After output
truncation, use a concise text request, then bounded rolling chunks on repeated
truncation when messages can be split. Never install truncated output. The
output allowance remains unchanged. Cancellation, foreground takeover or a
changed binding, revision or generation retires the draft. Exhaustion ends
background retries without disabling foreground recovery. While preparation runs, context usage continues
to show the old window plus new output. Installation publishes one recomputed
occupancy immediately before `compaction_end`, so the UI switches once rather
than exposing the summary request's transient token count. Runtime status also
carries the checkpoint generation; delayed status from the previous generation
cannot restore the pre-checkpoint occupancy after that switch. Inside one
generation, durable occupancy uses the strongest successful provider-usage
base plus messages appended after that base. A smaller subsequent usage
snapshot never lowers that durable ledger. Installing a checkpoint removes
the covered messages and therefore starts a fresh ledger.

Ordinary requests preserve complete tool results and thinking blocks. No
request-local text caps or cross-checkpoint trimming state exist. Below the
safe boundary, pending background work does not block continuation. At the
boundary, main and child agents wait instead of rewriting an earlier prefix.
An installed checkpoint replaces only its frozen range; messages appended
after its anchor remain intact, including unsummarized reasoning and tool
results. A checkpoint that cannot fit with that live tail must recover or
block the request. Formal summary preparation, bounded retained-window recovery,
overflow recovery, instruction review, and authorized extension projections
retain their existing safety checks. Explicitly disabling automatic protection
does not silently enable a separate request trimmer. Provider cache availability
and gateway routing remain outside the runtime's guarantee.

**What survives a checkpoint.** The default summary family combines native
PI-Agent's rolling summary with a bounded continuous recent window. Older
history is summarized; recent user, assistant, tool-call, and matching
tool-result messages remain first-class model context. The window is validated
before persistence: errored or aborted assistant messages and orphan tool
results are dropped, and a single oversized message is visibly truncated
without deleting its provider identity or matching tool structure.

For coding sessions, both cached and text requests ask for a replacement
checkpoint. Consolidate completed work into milestones and retire obsolete
details while retaining active constraints, unresolved obligations, decision
rationale, verification status and named references. Stable size is a prompt
goal. No summary length target is enforced by this instruction.

After a successful coding summary, the checkpoint builder supplements the
complete provider text with missing historical evidence. This is local and
uses no additional model calls. Cached, plain and chunked requests share the
same final pass. The previous checkpoint and intermediate chunk summaries
supply structured constraint, decision and reference bullets. User messages
in the summarized range supply explicit references and short restrictions.
The pass ignores raw tools, thinking and fenced examples, excludes likely
secrets and routine CI links from automatic discovery, and treats the supplement as historical
context without authority to grant permissions. Later corrections take
precedence. URL withdrawals match whole links so withdrawing an issue leaves
its repository intact. Other literal withdrawals and named replacements are best-effort.

The supplement is rebuilt from deduplicated entries, capped at the smaller
of 4,096 estimated tokens, 2% of the hard limit and remaining space after
reserving the recent window and authored text. No entry is cut to fit.
Normal installation checks still apply. This does not alter model output
budgets, the personal assistant coordinator, or fresh-window rollovers.

The retention mode is selected from the lifecycle that requested compaction:

- An `active_turn` checkpoint is created while the provider must continue the
  current task after a tool result, a `toolUse` turn, or overflow recovery. Its
  recent window guarantees that the latest user goal survives even when one
  large result otherwise consumes the window.
- A `completed_turn` checkpoint is created at a terminal turn boundary, before
  a new user prompt, or for manual compaction. It keeps coherent completed
  exchanges, including assistant outcomes, so retained historical requests do
  not appear as naked executable instructions. The next user prompt remains the
  only new task after the checkpoint.
- The `fresh_window` family remains the deliberate no-summary exception from
  ADR 0064 and always carries an empty tail.

The retained-tail mode and `retainedTailShape: "recent_window"` are stored in
the checkpoint's opaque `details` field so restart and model switching replay
the same validated window. Checkpoints written before the shape marker retain
ADR 0136's conservative latest-user normalization. The window and summary are
re-estimated before persistence and continuation, so an oversized request still
cannot pass the guard. If one reduced summary request cannot fit, the range is
summarized in at most 16 contiguous rolling chunks before recovery falls back
to a carried summary plus recent window.

**Two compaction families.** Both run the same lifecycle — budget
re-estimation, host-core append, `compaction_end`, transcript row, warning:

- `summary` (the default) requests a summary from the model;
- `fresh_window` requests nothing and installs a checkpoint with an empty
- Both summary families use the same conservative text-size heuristic: four
  ASCII UTF-16 code units per token and one non-ASCII code unit per token.
  Traditional summary preflight, chunk sizing, rolling-summary reserves and
  bounded summary truncation measure the serialized prompt with this rule.
  Token-budget chunking preserves whole message/tool-call groups. Provider input
  usage calibration remains separate; the heuristic is not a model tokenizer.
  retained tail and a fixed marker text saying the history was reset without
  being summarized.

The family is resolved from a construction option, then
`ASTERDESK_COMPACTION_STRATEGY`. It is not a setting, is absent from
`AppSettings` and i18n, and exists so the no-summary mechanism is implemented
and testable.

**Model-facing surface.** `new_context` takes no parameters and starts a new
context window at the next turn boundary; it never clears or resets environment
state. Two budget reminders are appended to the live system-message journal,
each at most once per checkpoint window and reset when a checkpoint is
installed: one when the remaining budget falls to
`clamp(hardLimit * 0.15, 8k, 32k)`, asking the model to start closing out, and
one at 2,000 tokens remaining, telling it to write down whatever must survive.
Neither reminder is persisted or shown in the transcript. Later requests retain
the same reminder at its original position; removing it after one request would
invalidate that request's trailing prefix. Installing a checkpoint removes the
old window's reminder section before establishing the new baseline. Main and
child agents use the same journal owner and checkpoint cleanup.

The hard boundary follows Codex's default automatic-compaction limit: 90% of
the active model context window. A 16,384-token minimum headroom still applies
to small windows because AsterDesk estimates message tokens before the provider
serializes the fixed system/tool prompt; the floor is capped at half the
window. A model's maximum output is a capability ceiling and does not lower the
hard boundary. For a 315,000-token model background preparation starts
at 252,000 and the request guard applies at 283,500, regardless of a 128,000 maximum-output capability. The cut-point
target passed to pi is derived from the model window as 20% of the hard budget clamped to
8,000–64,000 tokens, then capped at half the hard budget; it decides where the
boundary falls, not what survives it. The active-user retention limit is 20,000
tokens, capped at half the hard budget so retention alone cannot fill a small
window and leave the summary no room. None of these values are configurable.

Silent-response recovery, progress-only recovery and Goal continuation
append a temporary named Pi section to the active system instructions.
Remove the retried assistant response from model input only. Cleanup must
preserve subsequent project instruction updates, tool changes and completed
messages. A newer system prompt takes precedence over the previous baseline.

Child agents use the same Pi turn projection as the main agent with their
own executable tools. Each rebuilt turn receives separate message and tool
arrays. Tool objects retain their execution bindings. A fallback request
must not advertise a tool revoked before the child context is rebuilt.

Before overflow recovery, discard one trailing assistant response from the
request even if Pi appended system updates. Replay the live instructions.
A later user message or tool result prevents removing an earlier response.
The existing single retry limit and compaction policy still apply.

Manual continuation locates the conversation tail independently of Pi
system updates. Remove trailing assistant frames from request history
only, stopping at user input or a tool result. Accepted silent notices
remove only the matching final response. Both retain live instructions.

Provider retries and child model fallback remove only the last non-system
message when it is an assistant error. Main-agent retries also accept a
truncated response without a finish receipt or usage. Preserve trailing Pi system
updates. Never rewind across newer user input, tool results, cancellation
or a completed assistant reply. Existing retry budgets still apply.

Provider retries and ordinary history replacement retain live system updates
at their chronological conversation anchors, including reduction-created
clones. Ignore all system messages in replacement history. Append additions,
redefinitions and removals from currently executable tools; imported history
cannot grant capabilities. Runtime refreshes patch named desktop-owned time,
memory, project, delegation and progress sections without dropping extension
sections. Explicit full-string prompt overrides still supersede prior sections.
Recovery nudges and their cleanup are scoped, chronological section updates.
System deltas do not terminate an open assistant/tool-result batch.

An installed checkpoint folds live system state into a new baseline. Unknown
or reordered replacement history folds conservatively instead of inventing
historical positions. Generated systems remain memory-only: restart establishes
a fresh authoritative baseline from current configuration, never imported
instruction/tool grants. Cached-summary requests preserve every exact system
delta on the wire while excluding all of them from durable source lineage.
Ordinary `openai-responses` bindings default to chronological standard
system/developer input messages. Directory-rule replacements and removals retain
their named-section semantics without rewriting earlier input items. Explicit
catalog `supportsMidConvoSystemMessages: false` still folds the current state.
Other APIs retain their existing defaults. Native tool updates remain a
separate opt-in capability; this does not enable `additional_tools`. Changes
to ordinary top-level tools can still invalidate the provider cache prefix.
Instruction review and Host execution permission checks remain mandatory.

Mode changes, expert revocation and extension activation project the same
active tool set into Pi's executable tools and system declarations. Tool-only
updates preserve the effective Pi instructions and named sections. History
restoration disregards imported system messages and uses current capabilities.

The desktop uses Pi 1.10 message conversion and compaction token estimates
for ordinary messages. Excluded shell output costs zero. Truncated commands
retain the upstream notice even when the full output could not be saved.
Active-turn reminders, tolerant history text extraction and system/tool cost
accounting remain desktop-specific.

During initial compaction planning, a large trailing result keeps its owning
assistant call, including across desktop guidance. Nonempty branch summaries
consume budget and form boundaries. Opaque metadata follows the next visible
entry without changing which turn owns it. Inline desktop guidance remains
part of the active goal. The subsequent recent-window reshaping, goal anchors,
summary templates, cache policy and background scheduling are unchanged.

The incoming user prompt participates in budgeting before the first provider
request. Each automatic summary attempt has a two-minute deadline and retries
transient provider failures under a bounded pi-ai retry policy (two retries
after the first attempt, 2s/4s backoff, cancelled by Stop); deterministic
failures such as quota or auth return at once. The
text summary preflight sizes serialized history and split-turn prefixes
with capped tool results. Like Pi 1.10, the text projection excludes structured
assistant thinking, including when a cached request falls back to text. It
preserves visible text, tool calls, previous summary text and tool evidence.
Oversized inputs may use bounded rolling summaries (ADR 0301). Chunk sizing
excludes thinking from its raw cost floor while retaining the image and tool
output safeguards. This projection never rewrites history, the signed cache
prefix, live window estimates or retained reasoning for compatible Completions
providers (ADR 0256). If normal compaction still fails during an automatic threshold or
overflow recovery, the runtime persists a short recovery checkpoint with the
previous summary (when available) and an aggressively bounded applicable tail.
The complete transcript remains durable and visible, while the next model
request receives only that recovery checkpoint and applicable tail. The
lifecycle event marks this as `fallback: "retained_tail"`; checkpoint details
also retain a redacted summary-failure code and retriable flag for diagnostics.
The checkpoint's mark carries the same `fallback`, so the renderer shows a warning and labels
the transcript row as a failed summary rather than a false success. If the
fallback cannot be prepared, persisted, or kept below the safe budget, the user
row and an assistant error remain durable and no provider request starts.
Provider-reported context overflow is the last recovery layer: omit the failed
assistant from model context, compact once, and retry once. A second overflow
remains terminal. Bedrock's `prompt is too long: N tokens > M maximum` form
maps to this path.

Automatic protection is always enabled and is not user-configurable. The
runtime still accepts a construction-time override that disables it, used by
tests; persisted `contextCompaction` settings are ignored so a session cannot
be left with the guard off and no way to restore it. Manual `/compact` remains
available while the session is idle. Checkpoint generation is abortable and
counts as running state until durable persistence completes.

## 5b. Operating mode and planning state

- Default product mode: **Agent**
- The product selector is **Agent | Plan | Goal**; the internal conversation page
  may still use `page = "chat"`
- Mode is session-scoped and persisted with session metadata
- Thinking level is session-scoped and persisted with session metadata
- Host configuration is mutable only while the session is idle. The renderer
  keeps mode/provider/model/thinking/permission controls editable during a run,
  treats the latest selection as next-turn state, and flushes one full
  configuration after the terminal event.
- Changing mode/provider/model/thinking level applies to the next turn and
  recreates the pi runtime when any runtime-affecting configuration changes;
  no in-flight runtime observes a queued renderer choice.
- The live planning indicator follows the turn that is actually running. A
  mode choice staged while a turn runs never flips the projected
  `planning`/`inactive` state mid-turn: the renderer keeps the state of the
  in-flight turn and only moves it to the staged contract mode after the
  terminal event flushes the configuration, so `Plan / planning` surfaces
  when the next prompt starts under the new mode. The Composer mode chip
  pulse and the compact transcript Planning row are that same live
  projection: the chip label may already show the staged mode, but it does
  not pulse until the in-flight turn projects `planning`.

The live planning state is derived and projected as:

```ts
type OperatingMode = "agent" | "plan" | "goal";
type ProposalKind = "plan" | "goal";
type PlanningState =
  | "inactive"
  | "planning"
  | "awaiting_approval";
type PlanExecutionState = "queued" | "running" | "completed" | "interrupted";
```

Plan and Goal are the two **contract modes** (D198). They share one durable
approval table, one projected `PlanningState`, one approval surface, and one
execution queue; a `kind` discriminator (`plan` | `goal`) on the proposal selects
the prompt, the artifact directory, and the user-facing copy. `Agent` is the only
mode with no kind, and is the only mode that executes freely. Because the
projection is shared, `planning` and `awaiting_approval` are always read together
with the kind to know which durable mode a session is in.

`Agent / inactive` enters `Plan / planning` only when the user selects Plan
while idle. In Plan, the Agent can
inspect, use context controls, run Bash through the selected permission mode,
and call `SubmitPlan(title, markdown, question)`. Host-core preserves the
submitted Markdown bytes in a new immutable
`.pi/plan/<unique-name>.md` artifact, records its relative path/hash/size and
structured title/question in `plan_approvals`, and moves the live state to
`awaiting_approval`.

Approval has only `approve` and `reject`. Approval commits `mode = agent`, the
explicit permission mode, an execution ID, and `execution_state = queued` on
the same `plan_approvals` row in one host transaction. The
same Agent then receives a fresh model turn with the Agent tool set. Reject,
absolute expiry, a pending interruption, stale response, or persistence
failure closes the approval row and returns the live state to editable
`Plan / planning` without granting execution tools. A later accepted Plan prompt
is a new turn: earlier `SubmitPlan` calls remain historical immutable
checkpoints, and the Agent must call `SubmitPlan`
once with a new complete Markdown snapshot to create a new artifact. If approval
already committed and a queued/running execution is interrupted, durable mode
remains Agent and the execution is not replayed.

Manual mode/model/thinking selection may be staged by the renderer while a turn
runs. Permission changes persist immediately because every tool call reads the
durable session policy; switching to Auto releases that session's currently
queued permission requests. Selecting Agent is an
intentional user override and does not synthesize a plan or approval. Each
session has one active turn, one pending approval, and one queued/running
execution; a second prompt or execution is rejected, while staged
configuration is submitted only after the session is idle.

`Agent / inactive` enters `Goal / planning` the same two ways, by user selection
while idle. Goal has the identical tool
surface as Plan, except that its submit tool is
`SubmitGoal(title, markdown, question)` and its artifact is written to
`.pi/goal/<unique-name>.md`. The submitted Markdown is a **goal contract** — the
outcome to reach, the acceptance criteria that prove it was reached, and the
boundaries that must not be crossed — not a list of implementation steps. A
submit tool is rejected with `PLAN_KIND_MISMATCH` when the session's active kind
is the other one, and with `PLAN_NOT_ACTIVE` when no contract is active.

When Goal needs an approval card, approval commits exactly what Plan approval
commits: `mode = agent`, the explicit permission mode, an execution ID, and
`execution_state = queued` on the same row. Under effective Auto, submission
commits those fields atomically and queues execution without a separate user
gate. The queued execution instruction differs by kind. An approved plan is
replayed as steps to follow; an approved goal instructs the Agent to choose its
own approach, verify every acceptance criterion by running the checks the
contract names, keep working while a criterion is unmet and an untried approach
remains, stop early only when a boundary blocks it, and close with a
criterion-by-criterion report of what was met and the evidence observed. The
runtime requires an accepted `CompleteGoal` evidence audit before it records
the execution as completed; a text-only final report cannot satisfy that gate.

## 5c. Thinking capability and stream contract

- Canonical levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`,
  and `max`. Session (and subagent) selectors also accept `omit`, which is
  not a catalog/binding capability: the runtime keeps agent bookkeeping at
  `off` and uses the low-level provider stream so no thinking override is
  synthesized (ADR 0194 / ADR 0295).
- The bundled models.dev release snapshot is authoritative for published
  reasoning support, thinking-level mapping, limits, input/output modalities,
  pricing, and other model metadata. pi-ai remains responsible for request
  serialization and adapter compatibility.
- Provider configuration cannot override published reasoning, thinking,
  limits, or other model metadata. The explicit attachment capability fields
  are the exception: `supportsImages` and `supportsDocuments` are effective
  binding overrides for the endpoint.
- Unsupported requested levels use the selected models.dev model's
  nearest-supported-level rule: scan upward first, then downward. A
  non-reasoning provider always resolves to `off`.
- Vision support starts from the same published model record. An absent or
  `null` `supportsImages` follows its image input; `true` or `false` explicitly
  enables or disables image transport for the configured binding. Unknown or
  custom ids remain conservative text/path models unless their binding
  explicitly enables image input.
- The effective level is passed to the pi `Agent`; provider-specific request
  serialization remains pi-ai's responsibility.
- Pi `thinking` blocks become `UiMessage.thinking` and
  `message_update.deltaThinking`. They never append to `content` or
  `deltaText`.
- Append-only `message_update` events set `stream: \"delta\"` and carry only the
  new chunk. The runtime keeps the full `currentAssistant` in memory, coalesces
  deltas every 16ms, and flushes before tool/terminal/abort/error/retry
  boundaries. `message_end` is the authoritative snapshot (D412).
- Restored assistant history reconstructs separate text and thinking blocks
  before the next turn.
- Restored history also reconstructs tool call/result pairs from persisted
  tool rows (`toolCallId`/`toolArgs`/`toolResult`), so a recreated runtime
  keeps its full working context — file contents read, command output —
  instead of collapsing to bare chat text (D127). An interrupted tool row
  restores as an errored result; a tool row whose assistant row was lost
  gets a synthesized call-only assistant carrier so call/result pairs stay
  well-formed for every provider API.
- Vision runtimes hydrate persisted image refs only from the session-bound
  attachment, scratch, and project roots. Images within the 10 MB inline
  safety bound become transient pi-ai image blocks; oversized or unavailable
  images become safe `@path` fallbacks. Oversized history hydration copies
  files without first loading their contents into memory. Base64 is never
  restored into durable UI messages or transcript records.
- Failed assistant messages remain durable diagnostic transcript entries but
  are never restored into pi model context on a later turn.
- Restored checkpoints clear provider usage from retained assistant messages
  for budgeting. That usage measured the pre-compacted request and must not
  make the summary + tail appear as large as the discarded context.
- Runtime recreation and model changes restore the newest valid checkpoint.
  Truncation keeps it only when its boundary remains in the live transcript;
  a fork copies/remaps it only when the child includes that boundary.
- A forked session receives a new session id and no shared runtime. Its first
  prompt creates a fresh pi runtime and restores context only from the child
  transcript, including the remapped tool call/result pairs.
- Message-scoped assistant Fork/Edit follows the same rule: the child
  transcript may stop at or replace the selected assistant response, but its
  next prompt cannot reuse the source session's runtime/provider cache because
  the session id and remapped transcript identities are independent (D134).

## 5f. Subagent delegation (D201, ADR 0062, ADR 0089)

The session Agent can hand separable pieces of work to delegates that run in
their own context, in the background, and report back on demand.

**Catalog.** Definitions are Markdown documents from two sources: the five
builtins shipped inline in `agent-runtime` (`explorer`, `code-reviewer`,
`test-runner`, `fixer`, `ui-designer`) and the global user documents under
`~/.agents/subagents/*.md`. There is no project-level subagent directory and
`.pi/agents` is not scanned for capabilities. User documents are filtered by
the app-local enabled state before they reach the loader, and the shipped
builtins are filtered by that same app-local state inside it (ADR 0270).
Electron main loads
`subagentProviders` in the sidecar params, so editing a definition takes effect
on the next prompt. The catalog is capped at `MAX_SUBAGENT_DEFINITIONS` (16);
a malformed or unreadable document becomes a launch diagnostic and never fails
the launch.

Frontmatter adds `permission: inherit | ask | accept-edits | auto` (default
`inherit`), which controls the scope the delegate's tool calls resolve under
instead of the session mode (§5f.1). `tools: inherit` (alone or with assignable
extras) opts a definition into the parent session's live tool catalog minus a
deny list (ADR 0246 / D415); builtins stay on today's whitelist. `idle-timeout`
and `max-duration` still parse for compatibility but no longer kill a run
(D328). Only builtin and user definitions may declare a permission scope —
both express a choice the user already made, whereas a project definition
arrives with the repository, so honoring its scope would let cloned code grant
itself `auto`. A project document that declares a non-`inherit` scope keeps
loading with a warning and its delegates run under the session's effective
mode; a user who wants the scope copies the document into their own agents
directory. Builtins, including the write-capable `fixer` and `ui-designer`, do
not override the parent session by default: they follow `auto` completely
(including explicit external paths) while `ask` and `accept-edits` retain
their normal approval behavior. An explicit builtin or user scope remains an
intentional override.

**Tools (ADR 0089, ADR 0308).** Delegation is a five-tool lifecycle, built in Agent and Plan
modes when the catalog is non-empty. All five belong to the mode's core set
rather than the on-demand catalog of §7.1. Plan delegates receive only built-in
reading/search tools and inherit session permissions without definition-level
overrides. Resumes reapply this restriction. Shell commands, file mutation,
plugins, and further delegation are unavailable to children. The parent system
prompt and Task description explicitly permit research delegation; child-only
restrictions appear only in the child prompt (tools spec section 10.2):

- `Task(agent, task, description?, model?, resume?)` — validates its arguments (an
  unknown `agent`, an empty `task`, an unresolvable model pin and a definition
  whose tools are all unavailable each return a tool error explaining the
  failure rather than throwing), starts the delegate **in the background**, and
  returns immediately with a `delegationId`. Starting fails with a tool error
  when the session already runs `MAX_SUBAGENT_CONCURRENCY` (10) delegates.

  The `Task` tool accepts an optional `model` parameter
  (`"provider/modelId"`) that overrides the delegate's model for that run.
  Resolution priority: Task.model parameter → definition frontmatter pin →
  session model. The parent agent sees a model summary in the system prompt
  listing all models marked `availableForSubagents` in provider settings. If
  the delegation catalog is empty, the prompt tells the model to omit `model`
  and use the definition pin, or inherit the session model when unpinned; an
  explicit key that exactly names the current session provider/model is treated as the same inheritance case. Other
  explicit model keys must be configured and enabled for delegation. Electron
  sends `subagentModelKeys` separately from `subagentProviders`: the latter may
  include definition-only pins, while only the former authorizes cached
  overrides and the model summary. Missing keys default to an empty list;
  successful on-demand resolution is cached separately from launch opt-in and
  does not rewrite definition pins or runtime reuse matching. On-demand
  provider matching uses the same unique id/vendor/name rule as pin resolution.
  A changed opt-in list retires the idle runtime on the next launch. Pins remain usable
  by their own definitions when `model` is omitted or when `Task.model` repeats
  that definition's own pin key, even without an opt-in.
  The Task definition catalog displays each default model and treats omitting
  or repeating that key as keeping the default. See
  [ADR subagent-model-opt-in](../../adr/subagent-model-opt-in.md).
  When a model key is not pre-resolved, the runtime asks Electron main to resolve it
  on-demand via the `provider.resolveSubagentModel` RPC. The started `Task`
  result details record the effective `modelId` and resolved `thinkingLevel`
  used for that run. The level is resolved after inheritance and target-model
  capability clamping; `omit` records that no provider thinking override was
  sent.
**Lifecycle presentation.** `TaskList` is an explicit status snapshot; its
label says that progress was queried. `TaskWait` is not a query: while pending,
it is represented only by the purple runtime wait indicator. A settled TaskWait
remains as a wait-completion record with its child roster. Completed tool calls
keep completed-action labels even while the parent turn or child work continues;
a stale streaming message flag does not override a terminal tool status.

- `TaskWait(delegationIds?, mode?, minCompleted?, timeoutSeconds?)` — suspends
  until a target completes or the wait is interrupted; it has no elapsed-time
  wakeups. `mode` defaults to `"any"`, so the first completion resumes the
  parent; explicit `"all"` waits for every target, and `minCompleted` selects
  the first N. Settled delegations return immediately, so a report can be
  re-read by id. The joined result is bounded to `MAX_TASKWAIT_RESULT_CHARS`
  (50k); omitted finished reports remain eligible for later delivery. Legacy
  `timeoutSeconds` is accepted but ignored. New user input releases the wait
  without stopping children. A report already included in a `TaskWait` result
  is marked delivered and is not auto-delivered again. Delayed model
  authorization must neither cache a grant nor launch a child after Stop,
  disposal, or a different run taking ownership. A cancelled Task signal also
  rejects launch/resume, but a successful background launch is not tied to the
  lifetime of its already-returned Task call. Resume-history reconstruction reads canonical rows when history previews are
  incomplete; admission is checked after each asynchronous read and again before
  registering a resumed run.
  `TaskStop` cancels delegates explicitly, while session disposal cleans them
  up. A user Stop only ends the parent turn: running delegates keep their
  permission scope, approvals and tools, and a Stop never presents a delegate
  that is still working as finished. `TaskStop` retains `stopped`, explicit
  disposal aborts leftover delegates, and task failures keep their original
  error/report semantics. Delegates cannot recursively Task; their existing
  tool/process cleanup remains part of their completion. Managed background
  Bash/Process ownership and explicit-stop semantics are unchanged.
  `runningSubagents` and `runningDelegationIds` report actual live delegates.
- `TaskList({ delegationIds?, includeHistory? })` returns running tasks only
  by default. Set `includeHistory: true` for the previous combined snapshot.
  An explicit ID list takes precedence and selects only matching tasks in
  any state, once per ID. Empty or unknown IDs return no matches. Use it
  when the user explicitly asks to check progress, not as a polling loop.
  For a running delegate, `turns` counts model turns started in this run,
  including the current turn. Child lifecycle events remain private.
- After a cold restart, TaskList with history includes the last 100 restored Task
  receipts alongside current records. Explicit TaskList and TaskWait ids also resolve
  older restored receipts. These status-only results count as settled for
  any/all and minCompleted. A persisted running receipt with no surviving
  owner is reported as aborted (interrupted). Live records take precedence.
  Implicit waits, scheduling, delivery and cancellation use live records only.
  Historical queries never replay child context or start a resume.
- `TaskStop(delegationIds?)` — stops running delegations (defaults to all);
  waits for each abort to settle, then persists `status: "stopped"` with
  `completedAt` on `details.stopped[]`. Stopped delegations read as `stopped`.
- `TaskSend(delegationId, message)` — queues one bounded steering message
  (1–4,000 characters) into a still-running delegate without stopping it. The
  receipt acknowledges queueing only; delivery is not confirmed, and a
  settled or unknown delegation returns a tool error. Resume remains the way
  to continue a finished chain.

**Live settlement.** When a delegate settles, the runtime refreshes its original
`Task` transcript row with the terminal delegation summary (`status`,
`completedAt`, counters, and failure details when present), using the existing
full `message_end` snapshot. This does not depend on the parent calling
`TaskWait` / `TaskList` / `TaskStop` or on other delegates finishing. The
snapshot retains the Task call's identity, arguments, tool timing, and token
usage; it does not execute the tool again or add usage to the parent turn.
The initial Task result is emitted first even if the delegate settles before
that result arrives. Electron persists the refreshed row through the normal
message outbox so session switching and history reload preserve the outcome.
An outbox write acknowledges only the snapshot sent to the host; a newer
snapshot replacing the same message ID during that write remains queued.
No new event type or storage schema is required.

**Delegate loop.** A `SubagentRun` is a second pi `Agent` in the same sidecar
process with the definition's system prompt, its (possibly pinned)
provider/model, its declared tools, and the same host connection. A pinned or
explicitly selected delegation model uses the exact provider/model binding
saved in Settings for its effective thinking capability; models.dev supplies
the baseline only. It runs under
the same bounded provider retry policy as the parent. A delegate has no turn
limit: it ends when it finishes, when the parent calls `TaskStop`, when the user
Stops, or when a terminal parent error aborts it (ADR 0253). A document that
still declares `maxTurns` loads normally and the key is ignored like any other
unrecognized frontmatter key. `maxTokens` is an optional per-definition
output cap (maximum 200000); omitted, `none`, or `0` follows the model's
published limit. It overrides `maxTokens` on the model built for that delegate,
so the adapter's derived `max_tokens` / `max_completion_tokens` /
`max_output_tokens` carry it, and it binds that delegate's own responses only —
the session's requests keep the model binding. A value past the ceiling is a
typo and is clamped rather than forwarded to the provider.
If a provider ends the delegate's response with `stopReason: "length"`, the
run settles as `failed` with `error.code: "SUBAGENT_OUTPUT_TRUNCATED"`. The
report starts with the output-limit explanation and retains any partial report
text after it, subject to the existing report bounds. Both `TaskWait` and
automatic feedback deliver that report to the parent; reaching the output
limit does not trigger an automatic retry or introduce a `truncated` status.
The built-in `explorer` declares `Read`,
`Glob`, `Grep`, and `Bash`, while `code-reviewer` remains read-only;
`fixer` and `ui-designer` can implement scoped workspace changes and use the
authorized session scratch directory for temporary artifacts. `test-runner`
preserves the requested suite and filters: it may correct startup conditions
such as the working directory or interpreter, but cannot silently substitute
tests, install dependencies, change expectations or fix source files.
`ui-designer` follows the existing design system and adds motion only when the
requested interaction benefits. Its `BrowserPreview` tool only opens a
live-reloading workspace HTML page; opening it is not inspection. Responsive,
keyboard-focus, and reduced-motion checks require available inspection tools
or project-provided browser tests. Missing checks are reported as unverified.
These roles report evidence, actual checks and unfinished work without a fixed
report template. Editor presets and runtime built-ins must remain identical.

**Delegation report quality.** Before adding model-fallback notes or other
host diagnostics, the runtime grades only assistant answer text produced by
this run. Replayed history, tool calls/results, tool-use narration, thinking,
Responses commentary, empty text and error placeholders are not reports.
A successful answer is `final`; a failed or interrupted answer with usable
text is `partial` without changing the terminal status. Without usable text
it is `diagnostic`, and an otherwise successful run becomes `failed` with
`SUBAGENT_NO_REPORT`. Length stops retain `SUBAGENT_OUTPUT_TRUNCATED` even
without text; display clipping does not demote a final answer. A recovered
fallback needs its own successful answer. Stop and wakeup rules are unchanged.

The settled Task snapshot keeps `details.reportKind` and, on failure,
`details.error.code`. TaskWait exposes them per entry in `details.delegations`.
Both explicit and automatic parent delivery label each bounded report with
its status, grade and applicable error code. Error descriptions, including
fallback diagnostics, come from runtime-owned codes, never raw exceptions or
provider messages. Running receipts and older snapshots can omit the grade.

A delegate's statuses are `completed`, `failed`,
`aborted`, `timed_out` and the registry-only `stopped`;
the terminal ones surface through `TaskWait`, whose text is
the report (bounded to `MAX_SUBAGENT_REPORT_CHARS`, 12k) and whose details
carry `delegationId`, `agent`, `modelId`, `providerId`, `thinkingLevel`,
`status`, `startedAt`,
`completedAt` when settled, `turns`, `toolCalls` and, on failure or timeout,
`error`. The same effective model, provider and thinking fields are included in
the immediate `Task` result and in lifecycle snapshots so live and restored
delegation views do not re-derive them from definitions or parent settings —
a running row can therefore label the delegate's own model before the child
emits its first message.
`startedAt` and `completedAt` are runtime timestamps in milliseconds and are the source of
truth for renderer delegation duration; the immediate `Task` tool-call
duration only covers starting the background work.

**Delegate context compaction (UP-12).** Parent and child actors use the same
resolved enablement/strategy, budget rules, checkpoint builder, summary prompts,
and asynchronous compaction controller. Each actor owns its raw entries,
checkpoint generation, request/cache lineage and cancellation state. Budgets
follow the child's effective model window, including a smaller fallback model;
provider calls at the first request, loop boundary and fallback are guarded.
Background summaries install only at a safe boundary after persistence, with
cancellation, binding/configuration and generation checked again after awaits.
A failed summary does not discard old history to force continuation.

A child checkpoint is private `Task.toolResult.details.delegateContext`
metadata, not a parent session checkpoint or a new visible message. The original
Task receipt and covered child rows must be durable before its checkpoint is
acknowledged and activated. Raw history remains intact. Parent model replay,
Task/TaskWait/TaskList results and visible Task text exclude this metadata.
Explicit resume restores the newest valid checkpoint from the durable chain,
retains later rows, and reads canonical rows if a history preview was truncated.
Stable entry IDs and the original delegation root survive process restart;
missing legacy checkpoints fall back to full history. Stop cancels compaction,
prevents late activation/provider continuation, and retains the UP-11 retirement
contract; no stopped delegate wakes automatically. Children share the parent's
file workspace unless a separate worktree was explicitly assigned.

The child transcript uses the main transcript's compaction rows for running,
completed, failed and interrupted attempts. Task receipt updates carry private
display marks only for that launch. They do not change the parent budget,
trigger parent warnings or count as execution steps. Keep up to 128 recent
marks per launch, including the latest checkpoint. Only that checkpoint carries
the summary. Legacy receipts can show their latest saved generation. The Host
reserves space for recent complete compaction marks in a truncated Task
preview, newest first within the existing byte limit. The child panel can
place these rows immediately. The display-only detail request supplies the
summary and any older marks that did not fit.

**Delegate lifetime (D328, ADR 0308).** The runtime does not idle-timeout or
duration-timeout a delegate. `idle-timeout` / `max-duration` frontmatter still
parses so old documents load, but those values are not armed. A delegate runs
until it finishes, fails, is `TaskStop`'d, or the runtime is disposed. While
the turn is open the parent agent judges whether to cancel via `TaskStop`; a
one-line heartbeat (who, status, elapsed, turns, last tool) is what it has to
go on while the delegate is running.

When the parent finishes its turn naturally while delegates are still running,
that turn settles normally and the delegates continue in the background. Each
completed report raises a session wakeup; reports that settle together are
delivered together in the next managed turn. A report that was already present
when the parent reached its terminal event extends that same run without a new
user message. Ending the parent loop does not abort the delegates.

A user Stop ends only the parent turn. Background delegates keep running with
their original permission scope and approvals; finished reports are held and
delivered once with the next real user message in the same session, never by an
automatic wake. Explicit session disposal and a terminal parent error abort
leftover delegates, skip resume, and return the session to idle so Continue is
not `AGENT_BUSY` (D352).

**Resumable delegations (ADR 0279).** `Task` accepts an optional `resume`
parameter carrying the `delegationId` of a settled delegation in the same
conversation. The resumed delegate is a new `SubagentRun` seeded with the
chain's prior messages — the original `task` brief plus every row the chain
produced — and then prompted with the new `task`, so a delegate that already
read or changed a file continues from that context instead of starting cold.
Seeding is transcript-backed: the chain's rows are exactly those carrying
`parentToolCallId` for one of the chain's `Task` calls, and they are converted
into provider messages with the delegate's own binding (a pinned delegation
model is not the session model). Nothing is kept warm in memory and no new
event type, storage schema, or tool parameter is introduced.

A chain is the sequence of `Task` calls that share one delegate session: the
first call, plus every later call that passed the earlier `delegationId` as
`resume`. The runtime rebuilds the chain index from the persisted transcript at
launch — each `Task` row carries its own `delegationId` and settled status in
`toolResult.details` and the resumed id in `toolArgs.resume`, with the agent
name normalized on rebuild — so resumability survives a sidecar restart.
Chain identity (`delegateSessionId`) stays internal; the parent only
ever passes a `delegationId`, and the reverse map resolves it.

A chain is resumable whenever none of its runs is live, whatever the last run
ended on: `completed`, `failed`, `timed_out`, `stopped` and `aborted` all
continue, and so does `interrupted`, which is what a run the app closed mid-flight
rebuilds as. A stop is a pause, so the chain keeps its transcript, its reads and
its session. A live runtime always blocks resume — a chain that still has a live run
is refused, and both the live records and the chain's own status must agree that
nothing is running. A chain whose read-only tool output exceeds `MAX_RESUMABLE_READ_LINES`
(50000) leaves the reusable list without an in-chain trim, so a resume never
silently drops history. The registry keeps at most
`MAX_RESUMABLE_CHAINS_PER_AGENT` (2) reusable chains per definition name and
evicts least-recently-active ones whenever a delegation settles; a chain that is
still working is never evicted, so the bound counts reusable chains and a live
chain may sit above it until it settles.

**Repeated diagnostic failures.** After three consecutive settled `failed` or
`timed_out` runs with the same specific diagnostic code on one chain, `Task`
resume pauses for the existing AskTool question before any child launch. The
question names the agent, latest delegation id, code and streak count, never
raw provider errors. It offers Do not retry or Retry just this once. Only that
exact single positive choice permits one launch; skipped/custom/negative answers,
cancellation and five-minute expiry deny it. Parallel resumes through any old id
share the same settled-run reservation: no duplicate question or reusable approval.
A new user-started turn may ask again; automatic report continuations may not
re-ask for the same settled run. Another failed run creates a new snapshot.

The explicit code whitelist is `SUBAGENT_NO_REPORT`, `SUBAGENT_OUTPUT_TRUNCATED`,
`SUBAGENT_CONTEXT_OVERFLOW`, `MUTATION_RETRY_BUDGET_EXHAUSTED`,
`PROVIDER_RATE_LIMITED`, `PROVIDER_UNAUTHORIZED`, `MODEL_NOT_CONFIGURED`,
`CONTEXT_COMPACTION_FAILED`, `CONTEXT_TOO_LARGE`, `SUBAGENT_RUNTIME_INTERRUPTED`,
`HOST_OVERLOADED`, `HOST_UNAVAILABLE`, `TIMEOUT`, `SUBAGENT_TIMEOUT`,
`SUBAGENT_IDLE_TIMEOUT` and `SUBAGENT_DURATION_TIMEOUT`. Only `reportKind:
"diagnostic"` qualifies; legacy receipts without reportKind qualify only for
`SUBAGENT_NO_REPORT`. Success, partial reports, stopped/aborted/interrupted runs,
unknown kinds/codes and nonspecific errors clear the streak; a different eligible
code starts at one. Rebuild uses Task transcript order, deduplicates rewritten
receipts and resolves resumes through any historic chain id, not DFS order.

Approval never grants file/tool permission or bypasses Agent/Plan AskTool
availability. Stop, cancel, dispose, mode changes (including switch-back), closed
turn admission, changed chain snapshots and invalidated history deny a pending
launch, including after approval while canonical history is loading. File-edit
retries retain their three-failure limit and Goal retains its eight-continuation
limit. Automatic subagent report delivery has no eight-turn cap.

Resume is strictly same-session and never queues: resuming a running
delegation is a tool error telling the parent to converge with `TaskWait`
first, and a chain has at most one live record at a time. `model` and `resume`
together are rejected, and a resumed run keeps the chain's recorded binding:
the `providerId/modelId` key it resolved is preferred, a chain rebuilt from the
transcript is matched by model id, and when nothing resolves it the run
continues on the definition's current binding and records the previous model id
as `modelChangedFrom` in its lifecycle details. Changing models on purpose means
starting a new delegation. An unknown id, an id belonging to another definition,
a still-running chain, an over-budget chain, and a chain whose rows are gone
each return a tool error naming the reason and, for an unknown id, the reusable
ids when there are any.

The parent discovers reusable chains through the system prompt, which lists
each chain's latest `delegationId`, its objective, and up to
`MAX_RESUMABLE_LISTED_FILES` (8) of the files it read (with a `(+N more)`
suffix past that). The list is recomposed when a delegation settles, around the
existing prompt sections. A resumed run is an ordinary delegation for
`MAX_SUBAGENT_CONCURRENCY`, `TaskWait`, `TaskList`, `TaskStop`, and lifecycle
snapshots. The immediate `Task` result and the lifecycle details add
`resumedFrom` for audit; the transcript renders a chain as one continuous
multi-turn conversation under its latest `Task` card, with no separate
"resumed" marker.

**Model pins.** `model: <provider>/<model>` in the frontmatter is resolved once
per launch in Electron main, where credentials and the models.dev snapshot live, against
provider id, vendor key or display name, and capped at
`MAX_SUBAGENT_PROVIDERS` (8) distinct providers. An unresolvable pin is omitted
from the binding map on purpose; the runtime turns the missing entry into a tool
error naming the pin, and never falls back to the session model. A definition's
`thinkingLevel` is clamped against the resolved model with the same
nearest-supported rule as §5c, except that the special `omit` value deliberately
sends no thinking override and leaves the provider adapter's own default in
control.
`agents.create` and `agents.update` accept the pin only in that
`<provider>/<model>` shape; a value without a provider half is rejected with
`SUBAGENT_INVALID` rather than written, because the runtime could never resolve
it. Only the slash is structural — the provider half is matched by a normalized
alias, so a display name containing spaces is valid.


**Ordered model fallback.** A definition may declare `fallbackModels` as an
inline list (`fallbackModels: [provider/model, other/model]`) or a block list.
An optional `fallbackThinkingLevels` list may pair one reasoning level with
each fallback (`inherit` or an empty slot uses the role default); a non-empty
list whose length differs from `fallbackModels` is a parse error, and an
unknown level is rejected with the offending pin named. The managed host `agents.create` / `agents.update` inputs and records expose
`fallbackModels?: string[]`; omission preserves a list on update and `[]`
clears it. Existing `model` pins and Task override priority remain unchanged.
A missing primary pin still fails before launch. Alternatives are resolved in
Electron with the definition pins and count toward the existing eight-provider
ceiling. They authorize only that definition, including when Task overrides
its primary, and do not enter the independent `Task.model` opt-in catalog.

After a provider failure exhausts that model's retries, or is non-retryable,
the same child Agent advances through these alternatives in order. Actual
provider-id/model-id duplicates are skipped; an unresolved alternative is
reported and skipped. The runtime removes only the terminal failed assistant
from model context, preserving the original user task and completed tools,
then continues with the next provider's adapter, credentials, request headers,
output cap, and re-clamped thinking level. The fallback pin's own level wins,
then the definition `thinkingLevel`, then the inherited parent selection, then
the current selection; `omit` stays omitted.
The completed tool history is never replayed by the fallback controller.
Host/tool failures, unexpected thrown errors, no-report outcomes, and Stop do
not trigger fallback. The run's original owner and abort signal govern every
attempt, and usage/counters include all attempts. No configured alternatives
means the existing single-model behavior.

Failure diagnostics remain in the child transcript, bounded parent report,
and additive `modelFailures` lifecycle detail. Lifecycle model/thinking fields
track the effective alternative, including after settlement and reload. If all
alternatives fail, the result remains `failed` with the final provider error.
See [ADR subagent-model-fallback](../../adr/subagent-model-fallback.md).

**Events and context.** Every event a delegate emits carries
`parentToolCallId` and `agentName` on its envelope, and Electron main copies both
onto the persisted row. When the runtime rebuilds model context it skips every
row with `parentToolCallId`: the parent only ever saw reports through
`TaskWait` or the runtime's completion prompt (D328), and replaying delegate
rows would both contradict that and reintroduce the context cost delegation
exists to avoid.

**Turn ownership (ADR 0308).** A delegate's lifecycle never reaches Electron
main's turn handling as parent activity. The parent may keep working or talk to
the user after `Task`. A parent turn stays open only for reports already
settled at its terminal event; delegates still running when it ends keep their
`taskTurnId`, permission scope and approvals, and their tool calls and usage
never count toward a later parent turn. `TaskStop`, runtime dispose, and a
parent fatal error (D352) abort a still-running delegate; a user Stop ends only
the parent turn. The session runtime retains the delegate ledger across
idle-runtime replacement, and the sidecar hands finished reports to Electron
main through opaque continuation tokens rather than model-initiated polling.

### 5f.1 Delegate permission scope (ADR 0089)

A delegate's tool calls flow through the same host `tools.execute` path as the
parent's. When the definition declares a non-`inherit` `permission` **and its
source is `builtin` or `user`**, the sidecar attaches the scope to the
delegate's tool RPCs and host-core resolves the call under that mode instead of
the session's effective permission mode. With no declared scope — the default,
and the policy used by the builtins — no override is attached, so the delegate
inherits the parent's effective permission mode, including `auto` for explicit
external paths. A `project` definition's declared scope is dropped at parse
time with a warning, so opening an untrusted repository cannot escalate its
own delegates past the session mode. Two gates stay above any explicit scope,
exactly as they stay above the session mode: the contract modes' hard deny
(delegation only exists in Agent mode) and the external-path gate. An explicit
`accept-edits` still means "Write/Edit inside the workspace resolve without a
prompt; external paths and other tools keep their normal approval behavior";
an explicit scope remains an intentional override.

The surrounding contracts live in `03-tools-and-permissions.md` §10.2 (what a
delegate may call), `04-data-storage.md` §4.7a (persisted attribution),
`04-ux/03-permission-ux.md` §6a (more than one pending request) and
`04-ux/08-component-spec.md` §9.9 (how a delegation reads).

### 5f.2 No in-process sibling or parent-to-parent Task channel (D326, ADR 0165)

Concurrent `Task` delegates do not message each other, and the parent Task
runtime does not address other conversations. The in-process `Peer` mailbox
(ADR 0138 / ADR 0140) and the host-core A2A broker (ADR 0147 / ADR 0162 /
ADR 0164) are withdrawn.

Coordination stays on the existing delegation contract: the parent writes
independent briefs, starts `Task`s, and collects self-contained reports through
`TaskWait` / `TaskList` / `TaskStop`. A later round of work, if needed, is a
new `Task` whose brief includes earlier reports. `A2A` and `Peer` are not
assignable tools; a definition that names either is treated as an unknown
tool name and dropped with a parse warning.

### 5f.3 Plugin-mediated session collaboration (D409, ADR 0239)

Ordinary delegation, parallel work, and subagent follow-up default to Task,
including resume. SessionTask creation requires an explicit user request for
a separate session or conversation. Contacting an intended existing session and
managing already-authorized session work remain supported. Unavailable Task
tools must not silently fall back to SessionTask. Routing does not override
mode or permission restrictions. See [Task routing](../../adr/task-and-session-routing.md).

The official `pi.session-orchestrator` plugin is the reviewed exception for
durable cross-session communication. Its `desktop.control` calls are composed
outside the `Task` runtime and are admitted only from the plugin's active
Agent tool invocation. Host-core owns the source/target Session IDs, durable
delivery ledger, permission ceiling, actual target turn, completion callback,
cancellation, restart fence, and transcript provenance. Existing sessions keep
their own project, model, context, and permission configuration; a newly
spawned worker inherits the initiating session's project and permission
ceiling.

Session messages are framed as agent-provided task data and never become new
human authorization. A completion callback is durable and at-most-once, and
does not automatically trigger another callback. This path does not restore
the withdrawn `A2A` or `Peer` tools and does not change `Task`, `TaskWait`,
`TaskList`, or `TaskStop` semantics.

### 5f.4 Independent background scheduling (ADR 0308)

A session-level `SubagentScheduler` owns the delegation ledger across parent
turns and across idle-runtime replacement in the sidecar. It derives a single
`ready` state and opaque token from settled, undelivered reports; the token
authorizes a wake only and never carries report text into Electron main.

Three delivery rules apply:

1. While the parent turn is running, reports that settle before the next model
   request are appended to that request as marked untrusted subagent data.
   Reports already present at the parent's terminal event extend the same run.
2. When the parent turn ends naturally, delegates keep running. Once reports
   are pending and the session is idle, the sidecar emits
   `subagent.deliveriesReady`; Electron main checks the session identity and
   busy state, then starts a managed turn with the fixed neutral prompt
   `Review the completed subagent reports.` and the current token. Reports
   completing together are delivered together. Busy or degraded admission is
   retried after the current work settles.
3. A user Stop pauses automatic wakeups while leaving delegates alive. A
   finished report stays pending and is attached once to the next real user
   message in the same session. Starting a turn or cancelling the wakeup
   invalidates the previous token; a stale token fails with
   `SUBAGENT_CONTINUATION_STALE` and never starts a turn.

The runtime exposes `pendingSubagentReports(): { ready, token }` and the sidecar
RPC `agent.pendingSubagentReports`; without a live worker it returns
`{ ready: false, token: "" }` and does not spawn one. Electron main marks only
real user prompts through a private object identity, so serialized callers
cannot claim a continuation. `getStatus().isRunning` excludes unfinished
delegates; `runningSubagents`, `runningDelegationIds` and `subagent.status`
remain the observability surface. Idle runtime release keeps a worker that
owns live delegates or undelivered reports.

A parent Stop or settlement clears only root pending approvals and leaves
approvals, tool rows and permission scopes owned by a running delegate intact.
Delegate permission requests never mark the main turn as waiting for approval.
Late Task snapshots and delegate events may update their original cards after
the parent turn settles, while stale parent turn events remain filtered.
Plugin per-turn model context sees only the real last user message; injected
subagent reports are appended after plugin projection and are never treated as
a user instruction.

## 6. Providers & models

> Full policy: `11-provider-model-system.md`, `12-provider-config-schema.md`, `13-model-catalog-and-selection.md`.

Coverage strategy:

1. **Native providers** exposed by pi-ai (OpenAI, Anthropic, Google, and others available at pin version)
2. **OpenAI-compatible** first-class path for gateways and long-tail vendors
3. **Custom providers** with protocol profiles
4. **Refreshable model catalog** + **free-form model IDs** (no closed allowlist)

MVP UI always includes at least:
- OpenAI
- Anthropic
- Google Gemini
- OpenAI-Compatible (generic)
- Custom provider entry

Runtime responsibilities:
- resolve `(providerId, modelId)`
- resolve and serialize the complete models.dev record, or label an absent ID
  with the unknown generic fallback
- resolve model reasoning capability and effective thinking level from the
  models.dev record
- fetch secrets via host (never cache raw secrets in logs)
- translate vendor failures into provider AppError codes
- stream tokens/events to orchestrator
- support abort/cancel mid-stream

Local models are supported through OpenAI-compatible endpoints (Ollama, LM Studio, vLLM, etc.).

### 6.1 One-shot Composer enhancement

Composer enhancement uses the same resolved provider binding and retry
classification as an agent request, but creates a separate completion context
with exactly one user message and the static enhancement system prompt. It
does not instantiate a session agent, include transcript history, expose tools,
or persist a turn. The renderer receives only the trimmed text result; API
keys and vendor refresh credentials remain in Electron main. OpenCode Go
one-shots reuse the conversation id as `x-opencode-session` when a session is
present; otherwise the runtime synthesizes a per-call id so the gateway
accepts the request.

### 6.2 OpenCode session routing headers

Chat, subagent, context-compaction summary, prompt-enhancement, and plugin
one-shot completions whose provider is `apiStyle: opencode_go`, whose
`vendorKey` is `opencode` or `opencode-go`, whose pi-ai provider id is one of
those values, or whose base URL host is `opencode.ai` send:

- `x-opencode-session`: the durable conversation id, or a per-call UUID when
  the caller has no session
- `x-opencode-client: asterdesk`
- `User-Agent: asterdesk/<APP_VERSION>`

Caller-supplied headers override the client and User-Agent defaults. An empty
session header is restored from the conversation id so OpenCode Go cannot
return `MissingSessionID`. A provider-row `headers` map is applied after this
merge (headers plus a fetch wrapper) so custom values win over the OpenCode
default and over adapter last-writes. Reserved keys cannot smash
`x-opencode-session`. This is an agent-runtime concern, matching the
official Pi coding-agent attribution layer; pi-ai's `sessionId` stream option
does not emit `x-opencode-session`.

The context-compaction summary is a provider request of the same kind, but the
harness assembles its own stream options and never passes the session's stream
function, so agent-runtime applies the header merge to the model collection it
hands to compaction. That request carries the session's conversation id rather
than the per-call id the harness would otherwise mint, so a summary reaches the
same gateway backend as the conversation it summarizes.

### 6.3 Responses tool schema strictness

For `openai-responses` models, the shared provider binding defaults
`compat.supportsStrictMode` to `true`, allowing pi-ai to send explicit
`strict: false` on ordinary function tools. Omitting `strict` can cause
Responses services to normalize optional fields into required fields; Bash
then receives conflicting execution and task-inspection arguments. The
explicit non-strict flag preserves the tool's original optional properties.
An explicit catalog `supportsStrictMode: false` remains authoritative for
services that reject the flag. This applies to root and delegate model
bindings and does not change command execution or wait/yield semantics.

## 7. System prompt composition

```text
[base product prompt in English]
+ [operating-state prompt: agent/plan/goal]
+ [workspace info]
+ [tool instructions]
+ [project instruction chain, when present]
+ [optional user custom instructions]
```

The runtime refreshes active memory authorization before each Agent prompt.
New desktop conversations keep their default enrollment. When both enrollment
and the global switch allow memory, ordinary workers receive memory tools and
usage guidance. They omit `includeDirectory` from `memory.settings.get` and
ignore any unsolicited directory in the response. Workers should skip lookups
for greetings and self-contained questions and use the tools when earlier work
is relevant. Explicitly configured project context (ADR 0234) is independent.

For ordinary workers, `memory_recall` ranks authorized hits using bounded text
relevance before applying scope and record metadata. More negative FTS5 BM25
values increase relevance; lexical hits use their own higher-is-better quality.
All-term hits occupy the upper relevance band. On partial fallback, combine
term coverage and BM25 evidence for the same record without duplicating it.
This does not change raw `memory_search` scores, order, limits or visibility.

Only the personal assistant coordinator requests the bounded directory at
prompt time. Its own memory grant controls whether the runtime includes that
index in the system prompt. Revocation or a failed authorization check removes
active memory tools, guidance and the index on the next prompt.

The base prompt states collaboration rules explicitly, because omitting them
is what produced silent sessions: "prefer concise, actionable answers" was the
only relevant line, and a reasoning model executed it as saying nothing at all.
Required behaviours, each one an observed failure inverted:

- answer in the language the user writes in
- one sentence before each tool batch in the same assistant message as the
  tool calls, and no silence longer than one tool batch or 60 seconds of work
- anything the user asked is answered in visible text; reasoning is not shown
  to them and does not count as an answer
- the final message is self-contained
- work is carried through end to end rather than stopping at analysis
- tool calls go through the native tool-call interface; a call written as prose
  (notably an OpenAI-style `multi_tool_use.parallel` wrapper) does not run, and
  the runtime logs it when a model emits one

It also states a search preference that matches the host-side budgets in
[16-tool-result-limits](16-tool-result-limits.md): scope `Read`, `Grep`, and
`Glob` with their own parameters instead of hand-rolling `cat`/`sed`/`grep`/
`find`. `Read` accepts only an existing regular text file. When a file name is
uncertain or a directory must be listed, an Agent activates `Glob` for the
current prompt through `ToolSearch` instead of guessing a name or reading the
directory. `Glob.path` is a directory, while `Grep.path` may be one file or a
directory tree. Calls use `Read.offset/limit`, `Glob.path/limit`, and
`Grep.path/include/outputMode/headLimit`; `filesWithMatches` or `count` avoids
unneeded content. Workspace-relative paths remain the portable default, with a
bounded command in the active shell only when native tools are insufficient.
Grep uses a system `rg` when one is installed and an in-process searcher
otherwise; the agent calls Grep rather than shelling out to `rg`. Bash must
still not assume `rg` is present. The agent must not repeat a search whose
answer is already in context.

The edit-discipline block carries the line-anchored `Edit` contract of
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md): the op
table, the `+`-only body rule, "ranges name changed lines only", "re-ground on
the tag returned by every successful write", and the worked anti-patterns. The
sidecar's `Edit` schema is `{ path, tag, ops }`; `old_string` and `new_string` no
longer exist, and the sidecar's tool description must stay byte-identical in
substance to host-core's `builtin_tool_defs()` entry, because a model taught one
grammar and validated against another fails every call.

### 7.1 Active tool context and on-demand loading (D185, ADR 0048)

The sidecar builds one complete tool registry, but it does not serialize every
registered schema into every provider request. Each new user prompt starts with
the mode's core set plus any deferred tools that can be restored from successful
activation evidence still present in the effective session context:

- Root Agent file/shell core: `exec`, `Bash`, `Write` and `Edit`. Reads/searches
  are callable inside exec on the first and subsequent prompts. Delegates retain
  their native tool surface.
- Agent: `Skill` whenever the skill catalog is non-empty (D404, ADR 0230) — the
  `# Skills` section and a user-typed `/skill-id` both ask the model to call
  it, and a tool that is missing from the schema cannot be called at all
- Agent: `Task`, `TaskWait`, `TaskList`, and `TaskStop` as well, whenever the
  subagent catalog is non-empty (§5f) — a capability the model has to go
  looking for is one it will not use, and the delegation lifecycle is worth
  the extra schemas per request
- Plan: `Read`, `Glob`, `Grep`, `BrowserPreview`, and `Bash`
- approved Goal execution: `CompleteGoal` is added to the Agent core set only
  for the active execution, and is the evidence gate for completion
- both modes: `ToolSearch` when at least one deferred capability exists

In Agent mode, `BrowserPreview`, plugin tools, and plugin-development helpers
remain in the deferred set. Both contract modes keep
their read/inspection core available, while the kind's submit tool
(`SubmitPlan` or `SubmitGoal`) is exposed only during the planning state, and
only for the active kind. `CompleteGoal` is an execution-scoped exception: it
is available only after an approved Goal enters autonomous Agent mode.
Deferred tools are registered but their names and
compact
one-line descriptions appear in an `# On-demand tools` catalog; parameter
schemas do not. The catalog is bounded so a plugin with many tools cannot
recreate the original prompt bloat.
The model calls `ToolSearch` with an exact name or a short capability query.
The sidecar activates up to four matches, returns their names through
the patched agent loop's `addedToolNames`, and rebuilds the next-turn context with those
schemas. Providers with native deferred-tool search receive the definitions at
that load point; other providers receive the active definitions normally.

At the start of each new user prompt, the sidecar clears the in-memory deferred
activation set and rebuilds it from the effective context. Successful
`ToolSearch` results contribute their `addedToolNames`; successful results from
deferred tools contribute that tool's name. Only names still present in the
current mode's deferred catalog are restored. Failed rows, interrupted or
missing-result placeholders, and assistant/user prose never activate a tool.
The tool registry, host permission path, tool timeout, and workspace containment
rules remain unchanged. `ToolSearch` is local to the sidecar and does not cross
the host RPC boundary. Its activation marker is retained in the persisted tool
result, so a runtime restart or a new prompt can reuse an eligible capability
while that evidence remains in the effective context; a fresh search is still
required after the evidence is compacted away or otherwise absent.

For user-visible HTML deliverables, the default system prompt asks the agent to
activate `BrowserPreview` once after creating the page or making its first
meaningful visual edit, using a workspace-relative path. The agent reuses the
live-reloading preview while iterating instead of issuing repeated preview
calls. Generated, test-only, and non-visual HTML files are excluded. When the
tool is deferred, `ToolSearch` must activate it before the preview call.
### 7.2 Plan prompt requirements

The Plan prompt tells the same Agent to understand the request, inspect the
relevant repository/specification/test context, identify impacted files and
risks, include focused validation and migration/recovery implications, surface
open questions. When any initial or revised plan is ready, it must call
`SubmitPlan` immediately exactly once in the current turn with one complete
Markdown snapshot. An accepted new Plan prompt has no prior pending approval;
earlier submissions in the transcript are historical immutable checkpoints.
After reject, expiry, or interruption, the Agent may revise in the new turn and
must follow the same one-SubmitPlan rule. It must not claim that changes were
made. The host writes the immutable `.pi/plan/*.md` artifact; the Agent does
not write or edit it itself and does not receive a request-changes flow.

The prompt may describe Bash as permission-gated and potentially mutating. It
must not describe Plan as a strict read-only security boundary.

### 7.2a Goal prompt requirements

The Goal prompt tells the same Agent to negotiate a goal contract before any
autonomous work. It asks for what to achieve rather than how: the outcome, the
acceptance criteria, and the boundaries. It must not enumerate implementation
steps, because the Agent decides those itself after approval. Every acceptance
criterion must be objectively checkable by the Agent after execution — a command
that must pass, or an observable behavior. The Agent inspects the workspace and
asks about anything ambiguous first, then calls `SubmitGoal` immediately exactly
once in the current turn with one complete Markdown snapshot.

The one-submit rule, the historical-checkpoint rule, the revise-after-close rule,
the no-chat-confirmation rule, and the host-writes-the-artifact rule are the same
as Plan's, with `SubmitGoal` and `.pi/goal/*.md` in place of their Plan
equivalents. The prompt additionally states that once approved, the contract is
the standard the Agent works against: it pursues the goal autonomously, chooses
its own approach, and stops only when every acceptance criterion is verified or a
boundary blocks it.

### 7.2b Subagent prompt composition (D201, ADR 0062)

A delegate's system prompt is composed in the sidecar from three parts, in this
order: the delegation framing, the definition's Markdown body, and the tool
guidance its resolved tools earn. The body sits ahead of the workspace guidance
so a project's own instructions still have the last word.

The framing states the shape of the delegate's situation, which is not
inferable from the body: it is one delegated task, the delegate cannot see the
user, ask a question, or delegate further, it has exactly the listed tools, and
its final message is the only thing the main agent receives. Listed names are
the spawn-time resolved set when `tools: inherit` is on. Tool capability does
not authorize changes: investigation/review cannot edit source merely because
Bash is available. Necessary test/build artifacts and authorized scratch files
are allowed; implementation stays within the delegated scope. Blockers go back
to the main agent. Reports retain supporting paths, actual verification results
and unfinished work, distinguish observations from hypotheses, and use only
sections useful to the task.

Guidance blocks are the same text the session prompt uses, included only when
the resolved tools include the matching name: search/read scoping for
Read/Grep/Glob, edit discipline for Edit/Write, the command shell contract for
Bash, the `# Skills` catalog when `Skill` is present, and the scratch-directory
rule when the session has a scratch directory and the delegate can write. The
project instruction chain (§7.3) is appended last, so a delegate follows the
same project rules as its session. Delegate shell guidance and its Bash tool
description recommend Process only when Process is actually available. Otherwise
a persistent-service prerequisite goes back to the main agent, without WMI or
other detachment workarounds. Delegate Bash accepts a required `command` and
an optional `timeout`. It waits in the foreground until completion, timeout or
cancellation. The root session retains its existing Bash task control and steering
behavior. User-authored role overrides are not rewritten by preset updates.

### 7.3 Project instruction chain

The Electron main process first resolves the global
`~/.pi/agent/AGENTS.md`, then the session project's initial chain. For each
directory it uses at most one non-empty file in this order:
`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, then `.claude/CLAUDE.md`.
Entries run from the confirmed root to the target directory; the closest file
appears last and takes precedence. The combined UTF-8 content is capped at
32 KiB and sources are labelled under `# Project instructions`.

Electron main registers a trusted session binding before each prompt or
compaction request. An explicitly projectless binding is distinct from an
unregistered or cleared session. The worker supplies only a target path; a
worker-supplied root or another session's identity cannot choose the scan root.
The embedding host resolves the existing target or its nearest existing
ancestor to a canonical path. Targets within the bound project use that root.
For an external target, including one accessed from a non-project session,
host-core must first allow external Read access. Only then does the host walk
the canonical target's ancestors for a `.git` directory or regular worktree
marker and select that repository's root. Scratch and non-repository targets
receive global instructions only. Instruction links escaping the confirmed
root are skipped. Project-group metadata remains tied to the session project.

Before path tools (`Read`, `Write`, `Edit`, and
`BrowserPreview`), the runtime resolves the target chain.
Read claims are cached by exact target for one prompt. Mutations always
resolve again so new or edited rules take effect. The active instruction
section is replaced rather than accumulating unrelated sibling chains.

Discovering rules while executing a mutation is too late for the model to
have followed them. If the complete chain was absent from that actor's actual
model request, the runtime returns `INSTRUCTIONS_REVIEW_REQUIRED` with the
rules and leaves the original operation unexecuted. The model reviews them
and retries the original arguments through normal tool permission checks.
The transcript presents this code as a neutral instruction-review notice.
It states that the operation has not executed and the agent must review the
rules before retrying. The row, accessible status and expanded details use
neutral styling and do not claim execution completed. Keep the original
rules available in the disclosure. Other errors retain their presentation.
Subagents track their own active target chain and request visibility; target
resolution in a delegate never replaces the parent's instruction section or
the initial chain of a later delegate. A parent's context does not count as a
delegate review. Review evidence is checked against the final outgoing provider
payload after `before_provider_request` hooks. Receipts must retain their exact
issued text, acting agent identity, tool name and matching tool-call provenance.
Ordinary requests preserve both complete tool output and review receipts,
including the same delegate chain on resume. All retained evidence still counts
toward the budget; checkpoints and extensions may remove evidence.
Stripped, clipped or rewritten evidence cannot authorize mutation; unknown or
changed message envelopes fail closed. Hooks may still change unrelated request
options. After compaction, omitted rule evidence must be presented again before
execution.

Resolution uses the shared host RPC timeout (`DEFAULT_RPC_TIMEOUT_MS`), including
any wait for external Read permission. The private
`project.instructions.resolve` request accepts an optional `requestId`; the
runtime assigns a unique ID to each actual resolution. TaskStop, runtime abort,
disposal, host closure or the resolution deadline cancels that exact preflight
through `project.instructions.cancel({ sessionId, requestId })`, whose result is
`{ cancelled: boolean }`. Cancellation removes the pending read claim, and a
late response cannot update the active chain or repopulate the cache. A failed
read preflight falls back to the base chain without retaining a sibling's rules;
a cancelled read executes nothing. A failed mutation or recognized shell
preflight returns `INSTRUCTION_PREFLIGHT_UNAVAILABLE` and executes nothing.
Preflight evaluates permission; it never grants it or replays the original
operation automatically.

For Bash and Process starts, automatic target discovery deliberately covers
only a leading literal absolute `cd`, `Set-Location`, or `git -C` directory.
It is not a shell parser. Dynamic paths, scripts, later directory changes,
and additional targets require an authorized absolute Read in each target
directory and review of its rules before starting the command. Commands
without a recognized target can only validate the currently active chain;
arbitrary shell programs are outside automatic path-discovery coverage.

A changed root chain recreates an idle runtime on its next prompt. Nested
instructions are resolved again by the rules above. See
[Target-path instruction preflight](../../adr/target-path-instruction-preflight.md)
for the trade-offs and compatibility impact.

Settings provides dedicated management for the fixed global path. The Projects
view project-list menu provides an `AGENTS.md` editor for its corresponding
registered project root. Its IPC does not accept arbitrary renderer file paths.
Saves affect the next prompt without restarting the application.

## 8. Concurrency

| Scope | MVP policy |
|---|---|
| same session | single turn serial |
| different sessions | limited parallel |
| tools | sequential by default |
| `Task` calls in one assistant message | parallel; 10 running delegates per session (ADR 0089) |

Tool concurrency is expressed through pi execution modes: every catalog tool is
`sequential` and `Task` alone is `parallel`, and pi runs a batch sequentially as
soon as it contains one sequential tool. So an all-`Task` batch is the only batch
that fans out, and every other ordering guarantee is unchanged. Delegates issue
host calls independently, and host-core's one-mutation-per-session admission
keeps writes from tearing but leaves two same-path mutations unordered, so the
sidecar serializes `Write`/`Edit` calls that target the same normalized path
before they reach the host; calls on different paths never wait on each other.
This is what keeps the per-path edit-recovery rules of
`03-tools-and-permissions.md` §4d meaningful under fan-out.

Selecting another project tab affects only the visible shell workspace. It
does not dispose, abort, or re-root a runtime belonging to another session.

The ordinary assistant stream records `responseDurationMs` from its
`message_start` until its terminal response. Reset that anchor for every
assistant stream, including tool-loop continuations and recovered attempts;
provider setup waits and intervening tools do not count as generation time.
Completed and aborted message events carry this existing metadata through
transcript persistence so the context inspector can calculate tokens/second.

## 9. Abort semantics

- stop model stream
- attempt cancel interruptible tools
- do not auto-rollback completed writes
- mark turn aborted in UI/storage
- preserve elapsed response duration; when provider final usage is unavailable,
  estimate visible thinking plus answer output at four Unicode code points per
  token and persist it as `responseOutputTokens` so stopped-turn throughput is
  still available and visibly approximate
- renderer smart-stop transcript undo and structured Composer restoration are
  reconciliation after abort; they do not change runtime cancellation or roll
  back completed tool effects

## 10. Explicit non-goals

- no DOM knowledge
- no direct FS access bypassing Rust host
- no secret leakage into events/logs

## 11. Implementation status (M5)

Implemented: streaming turns over the OpenAI-compatible protocol path
(universal escape hatch, D024); one active turn per session enforced with
`AGENT_BUSY`; real `turnId` returned per accepted prompt; provider failures
mapped to `PROVIDER_UNAUTHORIZED` / `PROVIDER_RATE_LIMITED` /
`MODEL_NOT_CONFIGURED` / `STREAM_FAILED` / `TURN_ABORTED` where detectable.
The desktop development lifecycle rebuilds `packages/agent-runtime/dist`
before Electron starts so the spawned sidecar always executes the current
normalization and error-mapping source.

Tracked gaps (post-MVP backlog): richer system prompt composition (§7) and
provider/model catalog discovery beyond the currently wired paths.

## 12. Native Pi continuation runtime (ADR 0254)

The sidecar selects runtime by session source. Desktop-owned ids continue to use
`DesktopAgentRuntime`, host turn rows, and the host persistence outbox unchanged.
Opaque `native-pi:` ids use a dedicated coding-agent `AgentSession` constructed
with the original v3 `SessionManager`, Pi `ModelRuntime`, `SettingsManager`, and
`DefaultResourceLoader`. Native context is built by the SDK from the active tree
leaf, compaction, model/thinking changes, and context-bearing custom messages;
it is never reconstructed from renderer `UiMessage` rows.

The first native slice supports text prompt **without model tools**, stop/abort,
and explicit refresh. `createAgentSession` receives `noTools: "all"`; neither
built-in nor extension tools may bypass Desktop permissions. Tool parity awaits
an explicit permission bridge. Native extension startup/resource discovery binds
with the SDK headless UI and unsupported session-control actions; guards and
listeners are installed before startup appends. Binding failure disposes the
session and releases ownership. Pi extensions remain trusted local code, not
Desktop plugins.

A native fork (`native.session.fork`) branches the parent snapshot in memory:
the SDK extracts the anchored branch using its native label/compaction
re-chaining rules, drops later and sibling entries, and never touches the parent
file or its manager. When the anchored branch recorded no model, the child
records the parent session's saved provider/model; when it recorded no
thinking-level change, it records the parent's saved level, while an explicit
branch value (including off) wins. The child is published as a complete new
file whose staged and published bytes must still match the captured
device/inode/size/hash before it is projected or registered; an altered file
fails closed without returning a child. A fork is a data-only copy: it executes
no model and loads no project resources, so it stays available while the parent
is provider-unavailable or project-untrusted, without granting prompt

ModelRuntime performs its public offline initialization to restore the local
catalog and auth snapshot. Native Composer readiness uses native `canPrompt`,
not Desktop provider or secret availability. Owned idle leases remain usable;
active turns stay stoppable through retries/compaction, reject overlap without
disposal, and publish exactly one terminal event after SDK prompt settlement
and final persistence (including `agent_settled` hooks). An error rejection
uses the error terminal path instead.

The native dispatcher carries the optimistic `userMessageId`; a
`user_message_persisted` event acknowledges the SDK-assigned durable entry ID
after the guarded append. No caller ID is written into native JSONL. The
renderer reconciles active, retained, and cached rows by identity, never text.
Native abort refreshes the original transcript instead of smart-stop rewrite.

The saved provider/model and configured Pi auth must resolve exactly; there is
no Desktop provider fallback. Missing cwd, required project trust, unsupported
format, repair-needing newline, unavailable provider/auth, active lease, or
external byte change makes continuation fail closed while detail remains
browseable.


### Personal assistant context and recall

**Proposed · 2026-12-14.** This section describes the [assistant context proposal](../../adr/assistant-long-term-context-and-memory.md).
Existing behavior remains in force until implementation and acceptance.

#### Coordination reads

Desktop model tools select a single source. AssistantStatus defaults to tasks.
Use taskId for one task, view for a collection, countOnly for a total,
sessionQuery for session metadata or projectPath for worktree routing only.
AssistantReminder supports clock, count, get and list in addition to mutations.
Lists default to five records and allow up to ten (session metadata uses the
Host page). Mutations return only the affected schedule. The existing UI
snapshot, persisted ledgers, grant checks and reminder IPC remain unchanged.

An exact task read includes its source, attempt, available receipt, latest
recorded transition and, once the work session finished, its recorded summary.
Only the current receipt can supply a result, attributed to its worker.
`timeline: true` with `taskId` pages
recorded transitions in stored order and flags known gaps. A list prioritizes
decisions, includes counts by state and omits detailed results. Only owned
tasks are eligible. A count-only request returns just the total.

#### Personal conversation source lookup

Desktop enables the runtime-local AssistantHistory tool for its registered
coordinator in agent mode. The transport binds the session and rechecks its
identity when the read returns. The Host checks active registration and mode
under the storage lock. Only this path exposes assistant.history.search.
No generic session discovery or transcript access is granted to the model.

Choose a literal query (1–128 characters) or a messageId (1–256). The default
page has three matches and the maximum is five. Prefer user matches and return
one eligible neighbor on each side when available. A source contains its ID,
role, UTC milliseconds, revision, up to 600 characters and truncation flag.
Repeated IDs within one page refer to the first included source. Hidden,
withdrawn, errored, in-flight and collaboration messages are ineligible.

Keyword discovery covers 8192 recent sequence positions and up to 8 MiB of
indexed text. Exact ID lookup can reach earlier records. Read at most 128
candidates, 8 MiB of original records and a 16 MiB cold layout. A partial page
sets hasMore even when empty. A failed read never means no match. Each user
turn admits four searches and up to 24 KiB of expanded evidence and queries.
The next provider request and its transport retries can see the evidence.
The durable result retains only references. New turns, checkpoint inputs and
other sessions never inherit a copy of the retrieved exchange from the tool.

#### Assemble a request

Use one chronological conversation across changes of subject. Start the
normal assistant turn with the available rolling summary and recent messages.
The assistant can answer directly or call a scoped tool for a missing detail.
Do not run a background intent classifier, partition messages into work and
casual modes or prefetch records just because a project was mentioned. An
enabled, bounded memory directory may provide navigation metadata. Exclude
personal profile entries from this directory. Keep optional profile inference
and threshold-based compaction independent of request routing.

1. Resolve the assistant identity, current session, permissions and settings
   from trusted runtime state. Preserve system instructions, the current user
   request, intervening steering, active tool calls and matching results.
2. Retain a coherent, chronological recent window under the existing provider
   budget. Reserve room for tools, reasoning and output. Keep the latest goal
   recoverable through compaction and model changes.
3. For chat history, use only the assistant-scoped retrieval contract. It
   returns bounded lexical hits and a surrounding exchange from the personal
   assistant session, with source IDs, roles, timestamps and an explicit
   empty/error result. Host must derive the active assistant and its session
   from trusted state on every read. Host and runtime enforce page size,
   total allowance and cancellation. Do not expose global session search or worker
   transcripts. Favor explicit references and corrections over recency. A
   shared keyword alone cannot join projects. If “continue” has two plausible
   targets and the choice matters, clarify before acting.
4. Treat any later topic summary as orientation only. Preserve speaker,
   uncertainty, negation, scope, dates and source message references. Read the
   original exchange when a detail affects a decision. Deduplicate by source
   identity. Under budget pressure, drop unrelated material and redundant
   summaries first. Omit an unsupported claim if its qualification cannot fit.
   This proposal requires neither topic classification nor semantic search.
5. Keep unresolved discussion separate from registered work. A remembered
   request grants no authority to act.

#### Preserve the reason for a decision

When earlier turns leave the recent window, retain the user's stated problem,
the correction that changed the discussion, the reason for the selected
approach and what remains undecided. Keep suggestions attributed to their
speaker. Do not invent a causal connection from adjacent messages. Preserve
the distinction between considering a change, asking for a document and
authorizing implementation. A summary cannot authorize an action.

Apply selective retention only to assistant summaries with scoped history
recall available. Keep precise references needed for active decisions, pending
checks and constraints. Other references can remain in the original exchange.
Keep existing retention when recall is unavailable. If a later lookup fails,
acknowledge the missing evidence. Preserve worker summary instructions.

#### Answer from memory and delegate investigation

Assistant memory search and recall default to three records and return at most
five per call. Worker limits and authorization stay unchanged. Evidence choice
is a policy for the current turn. No background classification runs.

- For progress, blockers and previous decisions, use relevant evidence already
  in context or retrieve a small number of saved handoffs through authorized
  memory search and recall. Read the matching record before relying on it.
  Match project, task and relevant time. Report the last known observation
  with its date when known, remaining work and uncertainty. A sufficient
  answer needs no Git scan, task inventory or worker call.
- When the records cannot answer a request for investigation, delegate the
  question through existing session collaboration if authorized. Explicit
  requests to inspect current files, worktrees or commits can go directly to
  a worker. Reuse a suitable worker or pending check when available. Keep the
  original task undisturbed. Share only the technical question and applicable
  constraints. Exclude incidental personal history. Request only the finding,
  scope, observation time, evidence reference and uncertainty. Keep raw output with
  the worker. An inspection request grants no authority to implement changes.
- Resolve and validate the exact project or worktree through existing trusted
  routing and permission checks. Expose only necessary routing metadata to the
  assistant. Never substitute another checkout. If the target is ambiguous,
  clarify it. If no authorized worker can check, state the gap. Respect a
  request for recall only. Do not use delegation to bypass a denied read.
- For the assistant's own dispatch, approval, reported result or reminder state,
  consult the corresponding owner directly. A memory hit about project work
  cannot establish these separate transitions.

#### Bound assistant tool traffic before compaction

Ordinary conversation requires no task, project, receipt, reminder or history
prefetch. Distinguish the cost of sending tool definitions on each request
from the messages accumulated through tool calls. Keep the allowlist and all
owner checks. No separate model call is needed to route every turn.

The assistant runtime meters 64 KiB of new management and document tool
exchange per run and admits up to 32 calls. Reads leave at least one call
and 8 KiB for writes. Reserve 4 KiB per write before dispatch. Tool catalog
refresh, steering, model retries and provider continuations share this
allowance. History has its own budget. Answer cards remain interactive.
Oversized successful reads may yield an explicit partial result. Already
generated arguments, committed receipts and real errors can exceed the
allowance. This is not a cap on the full provider request.

Only the assistant adapter reduces SessionTask responses. Lists include up
to ten sessions. Status and batch waits omit report bodies. A single result
or single wait includes at most one complete finding of up to 4 KiB. Larger
findings are marked omitted and require a concise handoff. Preserve receipt,
acceptance and pause evidence. The plugin can still collect full status
internally. Ordinary workers retain its original contract.

- Select the read by intent within existing tools. Return an aggregate for a
  count, one observation for an exact lookup and a bounded page for browsing.
  Filter by authorized owner, subject and requested time range before copying
  or serializing results. Avoid building the management snapshot, enumerating
  unrelated sessions or querying other services to populate unused fields.
  Preserve required identity, permission and workspace validation.
- For memory and session discovery, return only enough metadata to select a
  match. Expand the relevant record once. Skip further pages and duplicate
  reads when the available evidence suffices. A changed revision, a new live
  check or a permission change requires revalidation. For worker status, use
  the matching receipt without including the report body. Fetch a bounded
  finding only when the question requires it.
- Ask the relevant owner for one scoped observation. A known task ID should
  resolve directly even outside the latest list page. Include its identity,
  stage, observation time, evidence reference and outstanding qualification.
  Omit project diagnostics from coordination results. When the target is unclear,
  return a small page of candidates and a continuation indicator.
- For explicit scheduling, support a clock-only read and a receipt for the
  affected reminder. A change still requires the current ID and revision.
  Keep schedule browsing explicit and paginated. Preserve existing callers
  that need the full list. Do not send unrelated registrations to the model.
- Bound each result at its source and enforce a cumulative allowance for tool
  inputs, results and recall across a user turn, including follow-up requests.
  Reserve space for the outcome of a write before dispatch. Stop optional
  expansion first. Return a complete, qualified record or an explicit partial
  result. Never cut a status field away from a blocker or interpret a missing
  page as absence. Preserve errors, cancellations and exact call/result pairs.
- Persist the small model-facing exchange from the outset. Keep detailed logs
  and reports with their owners. Do not reinsert expanded data on replay,
  restart or summary preparation. A repeated observation can be omitted from
  a recap, while a changed outcome retains its time and source. Never replace
  earlier observations in the original conversation or lower the durable
  token estimate to compensate for a smaller outbound request.

#### Separate concurrent task history from conversation

- Use the task owner for transitions, current state and available history.
  Routine progress updates refresh the task view without creating model
  requests, chat messages or memory entries. Preserve existing delivery of
  requested reports, collaboration callbacks, approvals and reminders.
  The chat launcher shows one live task outside the transcript. Prioritize
  pending decisions, count only other open tasks and distinguish waiting for
  dispatch from a running worker. A completed task keeps its recorded summary.
  Opening the card focuses the matching task.
  The panel and launcher use the same snapshot subscription. Closing the
  panel restores focus. Pending proposals stay collapsed until opened.
- A question about one task selects only that task. For an overview, count
  by state and page the requested subset, prioritizing decisions the user
  needs to make. Do not preload all open tasks on later turns. Keep a task
  reference with any decision pending in the conversation so a short reply
  can be resolved safely. Clarify ambiguous references before acting.
- For the same task, distinguish dispatch attempts, worker claims and the
  reported result. A delayed success from an earlier attempt cannot clear a
  later blocker. A reported result proves no rework. Preserve the owner's
  actual state and describe the result separately. Surface conflicting evidence.
- Keep active call/result pairs and the recent window intact. When summarizing
  older exchanges, omit routine transitions and superseded observations. Carry
  forward a relevant unresolved constraint or promise once with its source.
  Retire it when resolved. A recap cannot enforce a pause. Verify the task
  owner's acknowledgment before claiming a pause or cancellation took effect.
  Preserve the user's original words in history.
  A timeline request reads the available dated events for the selected task
  and reports gaps without reconstructing missing steps from the recap.

#### Observe managed work and deliver reports

Use one serialized scheduler pass to observe owned receipts and publish
one panel refresh per changed batch. Preserve each separately requested
delivery and its idempotency key. Ignore identical blockers on the same
receipt. A due report freezes the last observed state once and retries
with the same snapshot. Without a model bridge the scheduler can save
due reports from the ledger but cannot dispatch, resume or retry work.
Keep active tasks ahead of closed history in the 100-row panel.

A desktop grant for an authenticated projectless assistant must use an
explicit registered project or verified Git worktree. The source project
remains required without that override. Verify the plugin, source, target,
current attempt and exact message. Bind live permission waits to its turn.
A completed receipt carrying a recorded pause remains a user decision.

The Host-only `session.collaboration.taskGrant.ownsReceipt` accepts an
optional `idempotencyKey` to restrict an existing grant and message check
to one delivery. `session.collaboration.taskGrant.lookupDelivery` matches
the grant, plugin, source and delivery key and returns only the receipt
IDs or null for an absent delivery. Missing linked evidence fails closed.
Reconciliation after revocation cannot create or execute a delivery.
Neither operation adds a model tool or a plugin permission.

After collaboration settlement, reconcile only active receipts bound to
the settled worker session and turn. The scheduler remains responsible for
new dispatch, retries and requested reports. A missed
event falls back to the next scheduler observation. Paused tasks stay paused.
Routine observations neither start an assistant turn nor append chat messages.

Persist cancellation before revoking the grant. Resolve missing dispatch
acknowledgements by the original delivery key after revocation. Keep a
running worker in cancellation until the exact receipt is terminal. Retry
unavailable evidence with capped backoff, including across restarts. On
startup reconcile interrupted registration writes by original task ID and
honor earlier cancellation requests without replaying dispatch. Explicit
assistant reset still requires all managed work to be terminal.

#### Interpret dates and changes

On assistant requests the runtime prefixes each genuine user turn with
`[Recorded at <UTC instant>]` or `[Recorded time unknown]`. A typed prefix
remains in the original text below it. Restoring a missing, zone-free or
invalid calendar timestamp does not assign the restart time. Archived user
anchors use the same UTC formatter. This source metadata does not enable
the optional current device clock. Worker timestamp formatting is unchanged.

Keep the time a statement was recorded separate from the time it describes,
the date of a plan and the last observation of its outcome. A source-linked
claim must retain the source message ID, recorded UTC time, interpretation
timezone and date precision when those values are known. If the source zone is
unknown or the relative expression is quoted from another person, keep the
original words and mark the interpretation unresolved until clarification.

Only the personal assistant coordinator can enable the optional current device
clock. When enabled, refresh the device clock and zone at request preparation.
Place its named prompt section after the other runtime-owned sections,
including project instructions, memory, delegation and progress, preserving
their reusable prefix when only time changes. Keep the complete clock text,
timezone, precision and refresh policy unchanged. Ordinary Agent requests never
inject this clock, even if supplied the awareness option. This ordering does
not guarantee provider cache hits or preserve the following conversation
prefix on endpoints that collapse system updates.
Resolve relative dates against the original speaker's reference
point and known zone. Preserve the original words and date precision. “Three
years ago” can identify an approximate year. A quoted “tomorrow” may refer to
the day after an earlier conversation. Ask when ambiguity affects an action.
With time awareness off, avoid injecting a clock or guessing today's date.
Keep the [reminder service's clock](../../adr/assistant-one-shot-reminders.md)
for explicit scheduling requests. Message count never advances time.

A newer explicit correction supersedes the conflicting claim for the same
subject and time range. Preserve earlier facts for historical questions.
Resolve relative dates once against the original evidence on replay. If a
source is unavailable, disclose the gap before relying on a consequential detail.

#### Check evidence before reporting progress

For “I plan to start sync tomorrow” recorded on 2026-12-14 in Asia/Shanghai,
the target date is 2026-12-15. On December 16, without further evidence, say
“You planned to start sync on December 15. I have no update on whether it
started.” Neither completion nor failure to start follows from silence.

- Identify managed work through `AssistantStatus` and the matching project and
  task. For ordinary delegation, check the precise dispatch and receipt.
  For a reminder, verify registration or delivery independently of execution.
- Distinguish a proposal, authorization, dispatch, worker report, verified
  result and completion. Only claim the stage supported by the relevant
  owner. A passing test covers its tested revision and scope. A commit alone
  cannot establish deployment. Attribute external progress reported by the user.
- If an authorized check cannot resolve a conflict or stale result, give the
  last supported observation with its date when known. Recall alone must never
  resume implementation, schedule a reminder or reopen a completed task.

#### Limit recall and handle invalidation

Use the assistant's own authorized conversation for historical recall. Prefer
user text as a search key and include adjacent assistant options and the user's
selection as needed. Allow an assistant-originated reference such as a commit
ID to locate an exchange. Preserve roles and treat retrieved text as untrusted
history. Existing [desktop search](../../adr/session-content-search.md) access
alone grants no model access to other transcripts.

Only retrieve approved personal profile entries on demand with assistant
memory enabled. No automatic profile injection on a new session. Worker
transcripts stay outside assistant recall, even with project memory access.
No profile text flows into worker recall, prompts or delegation. Preserve
ordinary authorized memory scopes. Topic selection creates no profile records.

Revalidate the session, source revisions, visibility and permissions before
using an asynchronous result. Discard stale results on a switch, withdrawal,
restart, cancellation or revocation. Exclude invalidated content from future
recall and rebuild affected derived context from eligible sources. Validate
transcript, checkpoint, topic-derived data and retrieval-cache invalidation
separately. Preserve independent task receipts. If recall fails, retain the
current turn and safe recent history, and distinguish failure from an empty
result. Do not widen access or silently launch another model call.

### Personal assistant profile and clarification

Only the coordinator with active memory receives profile guidance. It uses the current model to summarize active global records on request and keeps profile summaries out of delegated tasks. Current explicit corrections take precedence in conversation. Explicit global preferences are saved directly after Host validation; decisions, unresolved items and other global memory changes require confirmation and may create separate records. Profile lookup does not scan transcripts. Optional background preference suggestions follow the separate policy below. Workers retrieve permitted memories through tools.

When a missing decision materially affects a durable task, the coordinator should clarify it with the existing question card before proposing work. Choosing an answer grants no task, permission, scheduling or spending authority.

### Assistant reuse of existing session collaboration (2026-10-27)

Assistant coordination reuses the enabled, scoped Session Orchestrator tool, not a parallel executor or assistant-only session partition. The exact tool name is admitted by runtime, reverse-RPC and Host guards; its original schema, risk and plugin authorization remain in effect. Ordinary plugin/MCP behavior is unchanged. No wildcard plugin access, direct Bash/file execution, Plan/Goal execution, or automatic authority upgrade is introduced.

Use ordinary collaboration list/status/result/send/spawn for explicit coordination, using existing creator/peer links and receipts. Progress lookup does not require a new task proposal. Reuse relevant sessions based on context evidence. Durable tracking and scheduled reports use the task proposal/grant controller. A direct spawn inherits the source directory and does not select an arbitrary worktree. Do not claim a schedule from a plain collaboration receipt or repeat managed-task dispatch. Missing plugins are reported, not silently replaced.

Answer directly when relevant, current evidence suffices. Use existing lookups for small gaps and qualify the scope of observations. Delegate execution or material investigation, reusing relevant work and requesting missing evidence from the original worker. The project owns its verification procedures. Ordinary coordination requests a separate reviewer only on explicit user request for that task.

When available input identifies an operation's target, use that operation without redundant discovery. Query only for missing information, ambiguity, or details required by an operation result. This coordinator policy is tool-independent; API routing and parameter details belong in individual tool descriptions. Identifying a target grants no authority and never skips required target validation or permission checks. In particular, known-session scheduling does not require a model-issued directory lookup; internal metadata reads, registration grants and dispatch-time validation remain unchanged. A denied lookup does not authorize changing targets or bypassing the sending permission ceiling.

Proposals in chat, the task panel and manual creation do not select a review phase. Changing the worker clears consent. The coordinator must distinguish a proposal from a scheduled booking. Without `startAt`, `AssistantProposeTask` saves a proposal pending user confirmation and does not dispatch it. With an authorized `startAt`, it registers the schedule directly. Registration does not mean the worker has started. A finished work session settles the task only with a nonblank result in the retained summary. Otherwise keep the original receipt, attempt and occurrence in `needs_confirmation` without redispatch, completion notice or recurrence advancement. Polling or a matching receipt update can settle that same occurrence once a summary arrives. A rearmed schedule can show the previous result until the next occurrence starts or misses its dispatch window. On reopening an older in-flight occurrence, discard its stale summary in memory before the first snapshot or new report. Preserve the receipt, event history and any report already prepared for retry. Attention notices are deduplicated per occurrence, attempt and outcome. A permission wait, failure or interrupted delivery stays a decision or failed state. There is no separate review stage and no manual acceptance step. The assistant reports the result and the user inspects the session transcript when needed.

For recurring desktop assistant tasks, commit an optional `completedRuns` index in the v2 task ledger in the same replacement as the scheduled transition and pending completion notice. Bind the task, zero-based occurrence and attempt, transition position, original grant and worker receipt to a SHA-256 fingerprint of the retained result (first 8,000 UTF-16 code units). Do not duplicate result text or reconstruct evidence from old ledgers, reports or notices. A failed write retains the old receipt for reconciliation. Retrying or retiring a chat notice never changes the index. Reject corrupt, duplicate or out-of-order entries on load.

Task management detail returns the most recent indexed run; with a timeline, only include runs whose rearm transition is in the requested event window. Omit this optional top-level `completedRuns` field on lists, counts, unindexed pages and cancelled tasks. Verify the current assistant identity and live source, Host and unrevoked registration before and after reading. A rotated grant may substantiate a historical delivery, not authorize present access. Check the original task generation, project, dispatch key, worker and source IDs, completed non-paused message and fingerprint. A verified run exposes occurrence, attempt, status, receipt and at most 800 result characters (with `truncated` when needed). Otherwise return only occurrence, attempt and `unavailable` status. This does not confer new dispatch rights or certify acceptance of the user's objective.

All created workers remain ordinary sessions. Collaboration creation publishes the existing sessionsChanged event before runtime admission; the renderer uses the normal new-project reveal helper without switching focus. Pathless sessions remain in the ordinary session list. Existing closed projects are not reopened by status-only updates. No new persistence or RPC contract is introduced. See [ADR: assistant collaboration reuse](../../adr/assistant-reuses-session-collaboration.md).


### Desktop system proxy resolution

In System mode the Electron host registers a read-only `network.resolveProxy`
resolver before configuring the sidecar pool. The request accepts only an HTTP(S)
URL without userinfo; it returns Chromium's proxy decision, never credentials or
settings. This process-level transport query is available to assistant, ordinary,
and sessionless workers, while all session ownership checks remain enforced.
It never forwards to Rust or exposes a tool to the model. Node applies the first
supported HTTP/HTTPS/SOCKS5/DIRECT route per request, preserves streaming request
bodies, and retains this routing during transport rebuilds. Failed resolution is
an error, not permission to connect directly. Headless hosts without a registered
resolver keep their existing environment behavior.


### Session snapshot memory and diagnostics (2026-11-20)

Normal request lineage, cached request capture and foreground/background
compaction snapshots isolate mutable containers before any await. Immutable
text/image strings may be shared in memory; provider-facing content, image bytes,
reasoning signatures, tool schemas, aliases and checkpoint boundaries remain
unchanged. Non-data extension values retain native structured-clone behavior,
including rejection of non-cloneable values. No historical records are rewritten.

Loaded sidecars emit a metadata-only memory sample to stderr at most once per
minute. It includes worker PID, V8 heap limit, heap/RSS/external allocations and
per-session constant-time history/request/delegate counters, compaction state,
retained-command/extension flags and hibernation eligibility. It does not walk
history, estimate context, log content/credentials, force GC or replay work.
Backpressured diagnostic writes are skipped. The timer does not keep a process
alive and stops on input closure/exit. These samples do not impose a global memory
budget or discard resumable state to make idle workers eligible for release.


### Compaction reconciliation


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


The rolling compaction summary is stored only in the session checkpoint and
serves context continuation. Personal assistant sessions may reconcile explicit
memory candidates once immediately before checkpoint installation. A dedicated,
tools-free profile request runs concurrently with continuation generation, owned
by the same compaction lifecycle. Both use the same immutable pre-compaction
transcript snapshot. Profile extraction reads original speaker-labelled messages,
including retained turns, never previous/new summaries or projected archives.
A separate authorized Host snapshot supplies comparison-only existing profile
and versioned project/daily evidence, not Worker speech presented as user text. The continuation prompt contains only rolling-history
instructions, not profile extraction or a durable-memory envelope. Its input,
cache, chunking, retained-tail and retry behavior are unchanged.

Profile requests use bounded original-message chunks (at most sixteen), never
feeding generated summaries or candidates into later requests. Oversized indivisible
messages fail extraction safely rather than being truncated. Profile failure does
not fail continuation; safe extraction status, chunk/failure/candidate counts and
provider usage are recorded separately in checkpoint details. Checkpoint usage
includes both continuation and all returned profile-attempt usage. Cancellation
cancels both owned requests, fences installation and prevents later chunks or
memory writes. Failed continuation cancels any pending profile. There is no new
60-second deadline, idle timer or after-turn profile job; requests use the existing
bounded compaction timeout/retry policy. Parsing, timeout, provider, permission,
or Host validation failures cannot block checkpoint installation.

Eligible kinds are user-stated `fact`, confirmed `decision`, explicit
`preference`, and unresolved `open_item`. Important new information from natural
user conversation is eligible without an explicit request to remember it.
Candidates retain exact original-user evidence, session and boundary message
IDs, source time, date text and precision, timezone, and uncertainty. Quoted
archives, agent-to-agent messages, assistant text, tools and rolling summaries
are not original-user evidence. An event date must occur verbatim in that
evidence; otherwise the runtime removes the date/zone and uses unknown precision.
Host independently validates the real session, project, active-memory permission,
boundary, evidence and dates.

The optional global `profileSection` is `work_learning` or `personal` for facts,
`stable_preferences` for preferences, and `current_focus` or `recent_activity`
for decisions. Facts in either dynamic section are session-local `fact` entries;
the runtime routes them to this scope even if a draft labels them global, so they
show in the active profile without global confirmation. Other non-global entries
and open items cannot carry a section. Discussing a project is eligible; worker
reports and memory previews are not user evidence. Do not infer ownership, fill
Legacy top-level candidate arrays are rejected because they have no chapter or
open-item assignment; the extraction response must use the complete object schema.
unsupported sections or relabel facts as preferences.
The five chapter meanings are explicit in the extraction prompt:

- `work_learning`: user-supported occupation, field, education, skills, tools and
  long-term direction; coding requests do not establish these facts.
- `personal`: language, explicitly stated timezone, life constraints and explicit
  identity. Message timestamps never establish a timezone.
- `stable_preferences`: supported recurring reply style, decision thresholds and
  formatting habits/corrections, without speculative personality labels.
- `current_focus`: recently sustained topics, interests/projects, reasons and
  latest supported state, not operational job logs.
- `recent_activity`: dated changes, events and progress, recent-first, not
  historical execution logs; unstated dates remain unknown.

Merge repeated topics into one short natural sentence per entry, aiming for at
most 40 Chinese characters or 25 English words without dropping qualifiers or
uncertainty. Keep verbatim evidence outside profile prose. Do not turn a one-off
test instruction into a stable preference or enumerate technical terms/tool steps. Background chapters may be empty. Omit worker model names, paths/line
numbers, RPC details, delivery times and scheduling debugging unless essential
to a user-owned fact. Full original conversation may clarify a user's statement,
but assistant/worker technical conclusions must not become facts attached to a
user request. Questions may support a recent discussion, not employment, skills,
ownership or completion. `openItems` are separate and require an exact user quote
for an action the user explicitly requested that remains unresolved at the end;
old reminders, completed/abandoned requests, quoted history and assistant
suggestions do not qualify. Todos stay outside the profile.

During compaction reconciliation, global preferences and global background facts
in `work_learning` or `personal` save directly after original-user evidence
validation. Preserve automatic provenance, never `user-confirmed`. Non-profile
global facts and all global decisions require the existing confirmation flow.
Generic memory saves are unchanged; old pending candidates are not bulk accepted.
Acceptance preserves section and provenance. Older candidates without a section
remain valid. Project/session entries may save directly; `open_item` maps to
`decision` with `waiting` status and stays outside the personal profile.

Merge and deduplicate candidates from every original-message profile chunk before bounded
selection: eight durable candidates, four session focus facts and four session
recent-activity facts, sixteen total. Preserve final-chunk continuation metadata,
usage and cancellation behavior. Durable candidates cannot consume dynamic slots.
The Host independently enforces the same limits and section/scope compatibility.
`memory.manage` with `profileSessionId` validates Host assistant identity and
returns active, non-deleted global records plus dynamic facts owned by that exact
session scope key. Other assistants, workers, todos and pending global facts are
excluded, regardless of mutable origin metadata. Missing this filter preserves
the existing management listing contract.

`memory.compactionReconcile` is narrowly allowed through both Host proxy and
assistant maintenance policies, bound to the verified caller's session.
Checkpoint diagnostics report `saved`, `unchanged` (empty/duplicate), `rejected`,
or `failed`, with safe saved/candidate/duplicate/rejected counts when available.
No raw failure text is persisted. A failed reconciliation never blocks checkpoint
installation. Regular assistant saves remain the primary path for sessions that
never compact.

Personal-profile documents retain immutable five-chapter snapshots separately
from evidence-bearing memory records. The desktop-only `memory.manage` actions
`profileHistory`, `profileDocument`, and `profileSave` require an enabled,
Host-registered assistant's `profileSessionId`. Manual saves require an exact
`expectedVersionId` (null only before the first snapshot), validate all five
chapters, and atomically create the next minor version without changing record
scope, evidence or confirmation state. Before the first compaction, manual
versions start at v0.1; first successful extraction creates v1.0 and later ones
advance the major version with minor reset to zero. Historical documents remain
read-only and session-owned; schema migration is additive and backed up.

Runtime forwards only the extraction lifecycle status and chunk/failure counts
as `profileDiagnostics` to reconciliation. A completed, positive-chunk,
zero-failure extraction reaches Host even when its admitted candidates are empty.
Reconciliation admits evidence but cannot allocate a major version by itself.
After the checkpoint is durably appended, Host finalizes a fresh five-chapter
snapshot in a separate SQLite transaction. Failed/partial extraction, failed
reconciliation and failed checkpoint persistence do not create a major version.
Snapshot failure is safely logged and never fails continuation compaction. File
append and SQLite history are not one atomic transaction; a crash between them
may omit a version, never create a version for an unpersisted checkpoint.
Finalization is idempotent per session/checkpoint, including replay after manual
edits. Every new major regenerates all chapters from eligible records; manual
prose remains intact in earlier versions, never pinned over future extraction.
See [ADR 0307](../../adr/0307-personal-profile-document-versions.md).

### On-demand daily profile

Desktop checks the primary assistant at startup, local midnight and on recovery.
Host selects the oldest unprocessed day among the six completed local days in
the existing seven-day authorization window. Only active or waiting Worker
daily records from authorized projects trigger extraction. Up to 32 dated
records and related project records (48 total, bounded by input budget) supply
context. No eligible day means no model call. Each day is processed once.
The assistant's selected provider and model run a separate tool-free request.
Failures retry at 15-minute intervals up to three failed cycles per local day
per running scheduler. Stop cancels extraction.

Desktop-only memory.dailyProfile prepare/apply rechecks the session, grants,
current version, source snapshot and daily evidence inside the write transaction.
Only session facts for current_focus and recent_activity may be added. Preserve
the three other chapters, manual prose and prior versions. History reports
source daily and an ISO local day. Automatic updates never append chat messages
or insert a profile in the prompt. For relevant questions the assistant may use
memory_list(view="profile") to read up to 1200 characters per dynamic section,
version, time and truncation status. Require enabled assistant memory and the
cross-project grant. Verify live status separately.

### Per-request plugin context isolation

For explicitly enabled managed local desktop sessions, each actual provider
request (including transport retries and tool continuations) reads the Main-owned
per-turn snapshot through `plugins.modelContext.read`. The sidecar is bound to
its own session. Context collection is limited to eight process plugins with
250 ms and 4,096 UTF-8 bytes each; failed or unavailable reads add nothing.

Only a temporary copy of the last user message receives identity-marked,
JSON-quoted untrusted reference text. Oversized supplemental context is dropped
rather than forcing a request over the model window. System prompts, durable
history and emitted transcript events are unchanged. The host freezes the first
result and rechecks authority on every request; revoked entries cannot revive.

Prediction caching is invalidated when providers are active, so it cannot bypass
revocation checks. Without providers, ordinary prediction remains available.
Assistant coordination, delegated runtimes, standalone completions, native Pi
and compaction use their existing paths without plugin context. This release
does not persist or replay context across turns.

### Provider continuation ownership

Only the main conversation may advance its provider continuation. Delegates,
compaction requests, profile extraction and follow-up predictions keep the
session routing key and disable continuation. Idle release preserves the
provider state for a subsequent restore. Final disposal clears that session
even if the runtime has already hibernated. A new start must wait or receive
AGENT_BUSY while disposal owns the session.

Native Pi v3 snapshots with context_edit entries cannot safely resume under
Pi 0.85.1. The old SDK ignores the edits. Preserve the original files and
follow the rollback preflight in the agent-runtime README.

## Optional request-prefix diagnostics

`ASTERDESK_REQUEST_DIAGNOSTICS=1` enables metadata-only stderr diagnostics for
the managed runtime's main conversational HTTP dispatches. Observation happens
on serialized adapter bodies after payload hooks, independently of transcript
events. Each actual HTTP attempt receives a runtime-local request number;
response status and final stream usage correlate with that number. An earlier
failed transport attempt need not have a usage record.

Records include ephemeral keyed system/tool/message/body hashes, byte and
message counts, the shared message prefix and first observed changed index,
request-local reduction counters, mode, deferred-activation count and context
generation. Hashes are comparable only within one runtime; provider/API/model/
endpoint changes reset prefix comparison. Request bodies, header names/values,
prompt/cache-key/session contents and response text are never emitted. The
diagnostic key is retired on runtime disposal. No persistence or IPC change.

Additional `request-fields` records distinguish appended system messages from
changes/removals to previously sent systems. They compare fixed groups covering
every top-level request property (unknown properties are grouped as `other`),
including cache affinity, service tier, reasoning, continuation and tools.
Final HTTP headers are compared in authentication, routing and other groups;
their names and values are never emitted. `message-diff` records describe the
first differing item's fixed role/type, byte count, recognized runtime section
markers, changed fields and matching positions when an item moved. Section
markers are hints from serialized content, not proof of trusted provenance.
Fingerprints retain 128 bits of runtime-keyed HMAC output. Detail records are
separate from the request summary to fit the Desktop logger's 1,024-character
string limit. An incomplete bounded comparison never certifies old systems as
unchanged. These records identify local changes, not remote cache retention or
routing decisions.

Inspection accepts only string JSON bodies up to 16 MiB with `messages`,
`input` or `contents` arrays. At most 4,096 prior message fingerprints are
retained. Longer comparisons are explicitly incomplete. Unsupported bodies
reset the prior snapshot and emit `inspected: false`; sink failure or stderr
backpressure never blocks the request. Disabled diagnostics allocate no
snapshot/key and do not parse bodies. WebSocket requests, compaction,
predictions and child streams are outside this observer's scope. A common
message prefix does not imply a common provider cache prefix when tools or
other top-level request fields change.

## Bound session expert

Main requests `experts.forTurn` on local managed sends (including edits),
manual retries, background report continuations and approved plan dispatch.
Check before truncation, turn admission or claiming the plan. A positive
result supplies `sessionExpert` to the sidecar; renderer input cannot supply
this authority. Compose it separately from the host baseline and mode/tool
rules. Reuse also checks the binding, prompt and invocation configuration.
Assistant coordination rejects an expert. This does not replace per-turn
model context.

For Agent mode, Main starts the session process after durable turn admission.
Only the primary receives the private tool catalog and a fresh invocation ID.
`experts.executeTool` is a session-bound reverse call, not a generic proxy to
state or approval RPCs. Validate the live host, turn, invocation, declaration
and call identity. Rust evaluates `experts.approveTool` without dispatching
an ordinary plugin tool. Recheck live authority after approval. Serialize
calls within one turn; a late permission reply must never dispatch into or
block a new turn. Normal completion flushes before settlement. Abort, worker
loss, session disposal and runtime shutdown retire affected instances. See [session experts](../07-plugins/19-session-experts.md).

On Stop, revoke expert grants and refresh executable tools before rebuilding
the Pi system message. Neither the active transcript nor the next provider
request may advertise a retired expert-only Task.

## Personal assistant scheduled wake

Program-owned idle chat replaces model-scheduled appointments in this source
candidate. Packaging an earlier wake build does not include these changes. The
[ADR](../../adr/assistant-scheduled-wake.md) records the decision; the
[IPC contract](01-ipc-protocol.md#personal-assistant-scheduled-wake) defines controls.

### Program-owned lifecycle

The existing `AssistantTasks` file ledger, controller queue and three-second timer
own eligibility and dispatch. No second scheduler, routing classifier, small
model or multi-checkpoint itinerary is introduced. Each started check has a wake
ledger row; it does not enter worker dispatch, reports or completion callbacks.
There are no model-created appointments: snapshot `pending` is always `null`.
The task schema no longer advertises scheduling; the controller rejects legacy
`mode: "wake"`, `wakeAction` and `prompt` inputs. Omitted/`execute` mode remains
ordinary executable work with its existing authorization.

Idle chat is off by default. Native enable requires new `policy: "idle-v1"`
consent, not old rule-follow-up or model-scheduled-wake consent. Idle defaults to
45 minutes, configurable integer 5..720; start interval defaults to 120 minutes,
configurable integer 5..1440. Use the trusted Host owner receipt timestamp, not
assistant/tool completion, a synthetic message or user-role text. Missing
trusted owner context blocks both manual and automatic starts.

Each trusted new owner input clears waiting and resets `cycleChecks` to zero,
allowing at most two paid starts in that idle cycle. It does not reset manual
pause, `lastRunAt` cooldown or the automatic daily budget. Silence, error and
started abort consume cycle opportunities; busy skips do not. Once a visible
message is published, wait for a new trusted owner input even if a cycle slot
remains. Automatic admission requires a full idle window, interval cooldown,
local 08:00 inclusive to 22:00 exclusive and at most four starts per local day.
Day rollover resets daily usage only, never an exhausted cycle.

Confirmed native Run now plus revision CAS requires no appointment. It bypasses
the idle/cooldown clock, automatic hours and automatic daily cap, not off, pause,
waiting, exhaustion, busy, no-owner or identity/input/publication fences. It
consumes one cycle start and updates `lastRunAt`, not automatic daily usage.
Native configuration and manual runs reject stale revisions without paid retry.
Pause/off aborts and invalidates generation and leaves no pending work. Enable,
resume, settings, restart and system resume rearm a full idle period without
resetting cycle/day/cooldown gates. There is no paid replay or late catch-up.

### Memory, fixed alerts and tool details

Memory stores durable context, not scheduled contact. Unfinished conversation
alone does not authorize an alarm, a memory-as-scheduler promise or a worker.
Program-owned idle checks are not appointments and ordinary chat must not claim
to reserve them or promise an exact check-in. A current explicit owner request
for a passive alert uses `AssistantReminder` under existing request evidence;
including cross-day alerts, it needs no extra wake-specific confirmation while
idle chat is paused/off. No rejected or unavailable idle check becomes an alarm,
worker or future-contact promise. A successful read is not a registration.

The per-turn policy repeats these boundaries even when the wake snapshot is
unavailable. Reminder mutations from model tools must bind to current trusted
owner input and the requested content/time, not a model-reported source label,
historical memory or quoted instructions. Native manual reminders, existing
reminder delivery, reminder reads and cancellation retain their normal behavior;
the wake pause switch is not a global alarm switch. No extra model classification
call, intent ledger, scheduler or database migration is introduced.
Model create/update includes `ownerRequest` (at most 512 characters), the entire
plain command from the current trusted owner turn. It is checked against Host
provenance, not accepted as self-attested authority. A narrow grammar matches
local clock/tomorrow, relative minutes/hours, offset-bearing ISO, daily/selected
weekdays/month days, and explicit text-matched rescheduling. Receipt-bound work
reports accept explicit `1分钟后汇报项目进展` or `把项目进展的汇报改到明天21点`
commands with an owned task receipt. Reminder and report commands cannot authorize
each other's type. Quoted, conditional, compound or unsupported wording, named
foreign zones and other recurrence intervals fail with actionable clarification;
native manual entry retains its full capabilities. This is a deliberate model-entry compatibility
tightening. Relative times remain anchored to Host receipt across retries;
active top-level tool/turn and current Host/history fences protect admission.

The assistant execution dialog supports on-demand tool input/output details,
including historical rows restored through the existing message-detail API.
Summaries distinguish reads, registration attempts and true business receipts;
errors/rejections cannot appear as successful appointments. Loading/retry/session
isolation applies to details, and model private reasoning is not a tool detail.

### Per-turn advisory state

Main refreshes bounded `assistantWakeContext` for ordinary coordinator launches,
including reused runtimes. The compatibility shape remains `{ sessionId,
observedAt, enabled, paused, waiting, silentCount, remainingAutomaticRuns,
timeZone, pending }`, with offset-bearing observation time, 0..4 remaining
automatic starts and `pending: null`. It derives from current controller state
and verified owner receipts, not historical appointment receipts. Reads do not
schedule, spend, mutate consent or queue behind paid generation. Controls,
primary-assistant changes and Host replacement fence stale reads. Runtime
validates bounds/session binding and replaces its prompt section each turn;
missing/invalid state clears previous availability without breaking normal chat.
Ordinary agents receive no section.

This state is advisory, not a grant or a model scheduling API. Current off,
paused or unavailable state overrides old assistant promises and old successful
wake receipts. Do not delete history to enforce precedence, claim that an old
appointment exists, or promise future checks. Resume does not revive legacy
appointments. No extra model pass or stored reasoning trace is introduced.

### Isolated generation and publication

`createAssistantWakeSchedule` obtains fresh complete conversation, owner
sequences and opaque history revision from `session.wakeContext`. Main's
idle-context adapter separately verifies receipt time via
`session.listOwnerInputs`; it is not an added wake-context wire field.
`generateAssistantWake` receives the selected model/provider, current trusted
persona, current time, program-owned internal `wakePrompt` and optional
authorized task/reminder snapshots. It is not a normal user turn and creates
no owner message or receipt.

For each admitted check the controller captures a detached
`dispatchContext: { state: AssistantWakeDecisionContext, trigger: "manual" | "automatic" }`
using the ordinary-turn state projection after budget reservation. Its session
and `observedAt` match the dispatch session/time; `pending` is null. Main and
Runtime validate exact fields, bounded values and enabled/not-paused/not-waiting
state before asynchronous dispatch/provider I/O. A present invalid snapshot
returns `invalid_input`; missing legacy input is explicitly unavailable, never
inferred from history. This snapshot is advisory, not a new authorization source
or live state: control changes still abort generation, with existing owner,
session, backend and Host atomic-publication fences unchanged.

The trusted tail on every model request repeats current state and scope rules.
Current status supersedes historical pause/off statements after native resume;
the model cannot resume anything itself. Historical one-turn reply constraints
such as "only reply received to this message" applied to that ordinary response,
not this check. If a clearly unfinished current activity makes a specific
progress question or concrete offer of help useful now, prefer one brief,
relevant message; no explicit follow-up request or registered task/reminder is
required. Vague/distant plans, repeated unanswered questions and no concrete
new value favor silence. Newer completion, cancellation and stop requests take
precedence; an enabled snapshot does not revoke a request not to follow up.
Do not infer that work remains unfinished merely from elapsed time. This is
contextual model guidance, not keywords, a score, another classifier or a forced
reply; silence is valid even for unfinished work. An empty task/reminder list
does not establish completion of conversation-only work. Historical owner
preferences remain data to interpret, not fresh instructions or authority.
Main's internal opportunity prompt and Runtime's per-request scope express this
same policy before and after optional reads. State and scope guidance share the existing
input-budgeted transient tail without persistence, new owner turns, extra calls,
retries, tools or any parser relaxation.

Only `read_tasks` and `read_reminders` are available, with at most two total read
calls over at most three model requests and no provider retry. No memory tools,
reminder mutations, workers, scheduling, delegation, file/browser access,
notifications or transcript writes are available. Web search is off. The
operation retains a 60-second deadline, AbortSignal cancellation and bounded
context/input/output budgets.

Each request adds a transient trusted system tail after the complete replayed
tool call/result batch. It states the remaining read-call budget, that snapshots
and conversation are data rather than format instructions, and concrete final
JSON reply/silence examples. Earlier phase tails are not replayed or persisted.
When both reads have been consumed, use the supported SDK `toolChoice: "none"`
while retaining declarations and original replay metadata; still reject any
provider-issued over-budget or unauthorized call. A valid decision may finish
before the read budget is spent. Include the tail in input-budget admission.
Do not add owner turns, extra requests, repair passes or retries. This is portable
phase guidance, not guaranteed JSON/schema constrained decoding; malformed final
responses continue to fail closed with the existing safe diagnostics.

Model-authored output is strictly `{ text: string | null }`: `nextWake` and all
other extra fields are invalid. Native runtime usage, accounting and typed error
metadata accompany the result separately; the model cannot author them. Abort,
timeout, malformed output, provider errors, unauthorized tools and exhausted
budgets are failures, not successful silence. Preserve usage/error accounting
for every started request, including stale/discarded results. Never stream the
draft into the transcript.

Failure results optionally include native `failure: { phase, request, code,
status?, message }`. `phase` is `initial_request` or `tool_followup`; request
is 1..3. Capture HTTP status at fetch time, including unsuccessful responses,
and classify both returned provider errors and thrown exceptions. Keep stable
top-level error codes. Canonical allowlisted summaries may identify rejected
replay metadata, tool pairs, declarations or output-limit fields, but never
copy provider prose, request/response bodies, credentials, headers or reasoning.
No error triggers an automatic retry, weaker tool permissions or silence.

`INVALID_RESPONSE` additionally carries an optional allowlisted `reason`,
normalized `stopReason` (`pending`, `stop`, `length`, `toolUse`, `error`, `aborted`, `deferred`), boolean
`endTurn`, and nonnegative safe-integer `textChars`. The latter counts joined
text-block UTF-16 code units before trimming/JSON decoding, never thinking or
tool payloads. Reasons distinguish error/deferred/identity/content envelopes,
truncation, nonfinal completion, tool-stop mismatch, missing decision text,
JSON syntax, nonobject roots, missing text fields, extra fields, wrong text
types and text exceeding 4000 characters. Envelope validation precedes final
decision validation; truncation precedes JSON parsing. Unauthorized tool checks
retain their existing precedence. Normalize before sidecar return, logging,
persistence and display. Unknown reasons/metadata are dropped; old generic
failures remain readable without invented detail. Never retain parser exception
snippets, repair JSON/fences, accept truncated output or retry for diagnostics.

Transient tool responses retain their original protocol metadata and complete
call/result pairs for the same selected model. Never display or additionally
persist replay metadata. Local HTTP adapter regressions exercise same-batch and
split reads through real Completions and Responses serialization, trusted phase
tails and final `tool_choice: "none"`, followed by text, silence, HTTP errors,
timeout and cancellation. Contract fixtures do not measure model compliance or
establish the cause/content of a historical provider failure whose original
response was discarded.

Main rechecks consent, generation, owner and idle fences before publication.
Host's `session.appendWakeMessage` atomically verifies primary identity, session
`ownerSeq`, global owner watermark, `historyRevision`, idle/queue state and
message-ID deduplication. Trusted new owner input immediately aborts obsolete
generation; edits/deletions of any bounded history invalidate drafts as well.
Append at most one complete assistant message, with no owner receipt, worker
callback, execution report or notification. A visible message sets waiting;
silence only leaves a possible second program-timed opportunity, never a
model-authored successor.

After successful Host append, Main reuses `assistantReminderDelivered` for the
complete `assistant-wake:` message. The renderer accepts this namespace through
the existing delivery handler and immediately merges by message ID into the
matching active and retained transcripts. Duplicate events never duplicate the
reply; delivery for another session never changes the visible session. Idle
messages never invoke notification/toast/chime callbacks, even without a
`recovered` flag, and never mutate ordinary run state, approvals or drafts.
The panel's `sent`/waiting result is not a substitute for this live transcript
update. Reloading history must not be necessary to reveal a newly sent reply.

Reserve cycle/day usage, `lastRunAt` and check identity durably before provider
I/O, then record the started check in the existing file ledger. Reserved or
running work is terminal after interruption; never retry or replay it on
restart. Cancel legacy nonterminal wake rows while preserving terminal history.
New optional native state is `policy`, `idleMinutes`, `intervalMinutes`,
`cycleChecks`, `nextCheckAt`, `lastOutcome` (`sent`, `silent`, `skipped`, `failed`
or `interrupted`) and `lastOutcomeAt`. No SQLite migration is needed. Schema 49's
retired natural-follow-up sender remains disabled; reminder check-ins and
execute tasks remain independent. The app must be running and the desktop awake.

[Testing](../../assistant-scheduled-wake-testing.md) separates deterministic
coverage requirements from optional, owner-chosen live paid acceptance. This
documentation change executes no real-provider or live-app tests.
