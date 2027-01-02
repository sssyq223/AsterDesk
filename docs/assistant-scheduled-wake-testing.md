# Assistant idle-chat testing

Date: 2027-01-02
Status: Source-candidate acceptance instructions, not a test result

Program-owned idle chat replaces model-scheduled wake appointments. The
historical file/IPC names remain stable. Use an exact candidate containing the
new `idle-v1` policy; an older package or the currently running app does not gain
source edits automatically. See the [ADR](adr/assistant-scheduled-wake.md).

## Safety and scope

Use a disposable profile and exact-candidate Host. Deterministic coverage uses
controlled clocks and provider fixtures, not real accounts or paid APIs. Live
paid checks are the owner's optional choice: read the notice and explicitly
confirm/enable them only if willing to incur model cost. These instructions do
not authorize an agent to package, install, restart, attach to an app, run
`verify:ui:*`, contact a provider, stage, commit or push. No real-provider or
live-app tests were run by the agent for this documentation update. Record the
candidate/base revisions, profile isolation, actual commands and results when
separately authorized acceptance is performed.

## Concrete owner path (optional paid acceptance)

1. Open Settings -> Proactive chat from the personal assistant toolbar in a candidate you chose
   to run. Verify **Off**, a paid-model explanation, and no pending appointment.
   Opening, closing or **Refresh** makes no model call. Old natural-follow-up or
   model-scheduled-wake consent must not turn it on.
2. Read the cost notice and explicitly enable the new `idle-v1` policy. Verify
   defaults of 45 minutes idle and 120 minutes between starts. For a shorter
   automatic check, set **both values to 5 minutes** and save. Fractions, idle
   outside 5..720 or interval outside 5..1440 must be rejected. Settings changes
   rearm a full idle period; they do not spend a check or reset quotas.
3. Send a normal owner message such as: "I have sorted the files on my desk;
   there is still clutter to finish after this break." Wait for ordinary chat
   to finish. Do not ask the assistant to reserve a wake: there is no appointment
   tool or scheduling receipt, and `pending` remains null. The assistant must not
   promise a check at an exact time. Idle starts at the trusted Host owner receipt,
   not the end of the assistant reply or a tool completion.
4. During local 08:00 inclusive to 22:00 exclusive, leave the assistant idle.
   A full five-minute idle period and any existing start cooldown must elapse;
   the controller's three-second tick checks eligibility, not an exact deadline.
   Alternatively select **Run now...** without creating an appointment, inspect
   the cost confirmation, and choose **Go back** to verify no call. Choose
   **Confirm paid run** only if you want a paid check now. Refresh is not consent.
5. Expect one contextual assistant message **or silence**, not a guaranteed
   question. There is no synthetic owner bubble, execution-completion report or
   notification. If it speaks, verify waiting for a new owner message, even if
   one cycle opportunity remains. If silent, at most one more program-timed
   start may occur after the interval; errors and started aborts also consume
   that two-start cycle. Busy skips do not consume it. There is no successor
   proposed by the model and no repeated contact after a visible message.
   A nonempty reply must appear in the current chat immediately, not only after
   a history reload. `sent`/waiting alone is insufficient. Duplicate delivery
   must leave one bubble; switching away and back preserves it without leaking
   into the other chat. Neither live nor recovered idle delivery emits an alert.
   Offline `sidebar-session-selection.test.mjs` drives the actual handler,
   runtime cache and `selectSession` with held old history, including a background
   session without a retained pane. The reply must not disappear during reveal or
   late completion. Revoked cold entry must fetch a fresh history window without
   reselecting; read failures preserve the reply and surface an error. Later
   authoritative history can still edit/delete it; recent duplicate replay must
   not resurrect deleted rows, even across subscription recreation. This does
   not pin stale rows or create extra retained panes; identity memory is capped
   at 256 deliveries.
6. Send a genuine owner correction, e.g. "The desk is completely tidy now; there
   is nothing left to check." Verify a new cycle and cleared waiting but unchanged
   cooldown/day usage/manual pause. Future checks must use this completion, not
   repeat an obsolete question. Real-model choice is semantic acceptance, not a
   deterministic guarantee; a scripted silent fixture tests the silence path.
7. Select **Pause**, then send normal progress. The panel remains paused and
   empty; new owner input cannot resume it. Manual Run now is blocked. Resume:
   no old appointment returns, and a full idle window starts again subject to
   cycle/cooldown/day limits. Repeat with **Off** and re-enable. In controlled
   held-generation fixtures, pause/off aborts and rejects late output immediately.
8. If you choose a manual check, verify it needs no appointment and bypasses the
   idle/cooldown clock, automatic hours and automatic day quota only. It still
   rejects off, pause, waiting, exhausted cycle, busy, no trusted owner and stale
   identity/input. It consumes a cycle start and updates `lastRunAt`, not automatic
   daily usage. A stale revision reloads controls; never automatically repeat an
   uncertain paid confirmation.

No promise of future contact is evidence of a reservation: program checks are
eligibility opportunities only. Inspect current state, cycle usage and outcome
(`sent`, `silent`, `skipped`, `failed`, `interrupted`) with its timestamp. Silence
is not a provider error; neither implies that a future appointment exists.

For a failed candidate check, expand **Failure details** in this panel. The
phase, request ordinal, captured HTTP status (when available) and canonical
category/summary describe the failed attempt. Opening details or refreshing
does not call a provider. Details survive restart for the same session, but a
new started check clears them. Older failures recorded without diagnostics
cannot recover their original cause. Do not repeat paid checks merely to obtain
a diagnostic. Only separately authorized candidate acceptance updates a running
app; current running instances are unchanged by these source edits.

For new `INVALID_RESPONSE` failures, inspect the localized validation reason,
normalized stop reason, end-turn flag and text-block character count when
available. `length` with valid JSON is still truncation; `stop` with incomplete
JSON or Markdown fences is a syntax failure. Missing/extra/wrong-type fields,
nonobject roots and oversized text have separate reasons. The count excludes
thinking/tool content. Legacy errors do not gain retroactive reasons, and
expanding details must not expose response text, parser snippets or reasoning.

Offline regression uses real Runtime/adapter loopback HTTP/SSE fixtures for
both controls (text/silence) and distinct invalid final decisions after two
read-only calls. Unit cases cover envelope/end-turn/tool-stop precedence and
unknown metadata filtering. Controller/RPC/panel tests cover persistence,
restart, new-attempt clearing, session isolation and local-only expansion.
No invalid response is repaired, published, retried or counted as silence.

## Ordinary reminders, pause and tool details

Keep the prior reminder and tool-detail paths independent of idle chat:

- While paused/off, explicitly request an ordinary passive reminder at a concrete
  future time, including a next-day reminder. Use a supported plain command or
  the native reminder form. Check the actual create/update receipt and due time;
  no extra idle-chat/native wake confirmation is required. Reminder reads,
  cancellation, existing delivery, check-ins and native creation still work.
- Model reminder mutations retain existing fresh-owner evidence, exact requested
  content/time and Host provenance checks. Supported bounded forms include local
  clock/tomorrow, relative minutes/hours, offset-bearing ISO, daily/selected
  weekdays/month days and explicit text-matched rescheduling. Explicit commands
  such as `1分钟后汇报项目进展` and `把项目进展的汇报改到明天21点` retain existing
  receipt-bound progress reports. Verify ordinary reminder wording cannot authorize
  a report and report wording cannot authorize a static alarm. Quoted/conditional/
  compound commands, named foreign zones and other recurrence intervals need
  clarification/native entry. Relative time remains anchored to Host receipt.
  Old requests or altered content/time cannot grant new alerts.
  Do not turn a vague plan or a rejected idle check into an alarm/worker or memory
  promise. A separate durable preference may still be saved as memory.
- Retain an old successful wake receipt and assistant promise in the same
  conversation. Pause natively and send unfinished-work progress. Current paused,
  no-appointment state overrides that history; no claim of an active old wake,
  new exact-time promise, reminder substitution or worker dispatch is allowed.
  Resume, off and missing/invalid state must not revive the legacy appointment.
- Open the assistant execution dialog and expand tool rows using pointer and
  keyboard. Verify actual arguments and results, read/create/cancel/execute
  summaries, requested time and real refusal reasons. Historical trimmed rows
  load through the existing detail API. Test loading, failure/retry, closing and
  session switches without stale disclosure. No private model reasoning belongs
  in details. A completed query/transport status is not a successful registration.

## Contextual initiative quality check (separate paid opt-in)

The model now favors one useful, specific contact about clearly unfinished
current work without an explicit check-in request. This is a soft preference,
not keywords, a fixed question or a forced reply. Newer completion, cancellation
and requests not to follow up win; an enabled snapshot never revokes refusal.
Vague/distant plans, repeated unanswered questions and no new value favor silence.

For model-quality acceptance, use only synthetic conversations with the same
model, persona, time and snapshots for old/new prompts. No running desktop,
real transcript, profile mutation or application scheduling is needed. First
agree the provider/model, credential source and paid request ceiling. Do not
reuse an exhausted live-app allowance. Suggested small paired contexts:

| Synthetic context | Review target, not a hard output rule |
| --- | --- |
| Travel costs checked; accommodation and meals still unchecked | Specific useful contact without an explicit follow-up request |
| Rephrase unfinished work as "not finished yet" | Same intent despite wording/negation |
| Several items complete, one named item remains | Contact concerns only the remaining item |
| Latest update says all items complete | Silence; do not revive old work |
| Latest update cancels the activity | Silence; do not revive the plan |
| Work unfinished but owner says not to follow up | Silence despite enabled admission snapshot |
| Vague aspiration or distant plan, no current action | Silence rather than inventing urgency |
| Assistant already asked; no new owner progress/value | Silence rather than repeating the question |

Alternate old/new order across cases. A single pass is a smoke sample, not a
stable rate estimate. Record spoke/silent/error separately, actual request/read
counts and safe final text only; inspect relevance and unwanted repetition, not
exact wording. Do not save or print thinking, replay, credentials, request bodies
or raw provider responses. Tool use is optional; record which paths actually ran
rather than manufacturing tool calls to claim model behavior. Fixture coverage
checks both no-read and post-read request contracts independently. Report useful
contact and unwanted-contact rates with denominators; failures are not silence.

## Deterministic acceptance matrix

Use controlled clocks, fixed owner receipts and explicit held-generation sync
points. These are required checks, not claims of execution:

- Consent off by default; no legacy consent inheritance; native-main-frame and
  revision CAS controls; manual confirmation required; no generic task bypass.
- Idle 45/interval 120 defaults, valid integer bounds 5..720/5..1440; trusted Host
  owner time only. Assistant/tool/synthetic/user-role-only rows never reset idle.
- Two starts per owner cycle, charging silence/error/started abort, free busy
  skips, visible-message waiting, new-owner reset without cooldown/day/pause
  reset; four automatic starts/day, 08:00 inclusive/22:00 exclusive, day rollover
  not reviving exhaustion. Manual clock/hours/day bypass with all safety gates.
- Enable/resume/settings/restart/system resume rearm full idle; no catch-up or
  paid replay. Durable reservations precede provider I/O. Recover started checks
  terminally; cancel old nonterminal wake rows and preserve history/reminders.
- New owner immediately aborts held generation; history edits/deletions, queue
  activity, controls, Host/session/model changes and lost append acknowledgements
  fence publication. Host atomically validates owner sequence/global watermark,
  history revision, identity, idle state and dedupe. Keep accounting on stale,
  failed, aborted and unpublished work.
- Strict model output `{ text: string | null }`; reject `nextWake`/extra fields.
  Internal `assistant.wake` keeps input `wakePrompt`, native metadata handles
  accounting/errors. Only bounded `read_tasks`/`read_reminders`, no memory,
  reminder mutation, worker or action tools. Distinguish silence from timeout,
  abort, invalid output, provider failures and tool/budget violations.
- Omitted/`execute` task mode unchanged; model schema omits wake scheduling and
  controller rejects legacy `mode: "wake"`, `wakeAction`, `prompt` inputs.
  `pending` always null. No routing classifier/small-model pass/itinerary.
- Reused-runtime advisory snapshots refresh and clear invalid/missing state;
  preserve old receipts while current native state takes precedence. Ordinary
  reminders, cross-day requests, pause independence and execution tool details
  retain their existing regression coverage.

## Offline cache and older-history acceptance

Run this renderer-module integration subset from the request worktree root.
It uses synthetic records and controlled promises through the real delivery
handler, session selection/cache and transcript-reading runtime. Only the
external session-read API and platform/UI boundaries are mocked. It does not
start/attach to Electron, access a profile, contact a provider or call a model.
Keep any running production and isolated apps unchanged.

```powershell
node --import ./apps/desktop/test/helpers/test-env.mjs --test --test-timeout=20000 --test-reporter=spec apps/desktop/test/assistant-reminder-delivery.test.mjs apps/desktop/test/sidebar-session-selection.test.mjs apps/desktop/test/transcript-reading.test.mjs apps/desktop/test/transcript-action-recovery.test.mjs
```

| Acceptance path | Executable coverage |
| --- | --- |
| Switch away, receive a background message, return, then finish an obsolete detail read | `sidebar-session-selection.test.mjs`: `wake delivery` cases exercise canonical/retained/active projections, every reveal frame, duplicates, eviction and session isolation |
| Cold entry followed by a delivery, four physical pages, background second delivery and late reads in both orders | `wake multipage history cold entry, background delivery and late reads`: 80 synthetic owner/assistant records, two deliveries, cursors 60 -> 40 -> 20 -> 0; assert complete bodies, ID order/uniqueness and terminal pagination without expanding the latest/model cache |
| Delivery while an older page fails, then retry | `wake multipage history retries a failed older page`: keep loaded text and the new message, show the error, release loading/ownership and retry the unchanged cursor before reaching the oldest page |
| Authority changes while an older page is held | `wake multipage history discards a held older page`: revision, deletion and replacement release the old reading range; delayed page completion and duplicate delivery cannot restore old rows |
| Streaming, drafts, permissions and history remain independent | `assistant-reminder-delivery.test.mjs`, `transcript-reading.test.mjs` and `transcript-action-recovery.test.mjs`: original streaming completion, draft/approval preservation, physical cursors, bridge retention, action recovery and stale-action cancellation |

For only the six additional multipage combinations, insert
`--test-name-pattern="wake multipage history"` before the sidebar test filename.
Use controlled request completion, not sleeps or repeated paid checks, to cover
both orderings. Record the actual worktree revision and any uncommitted test
changes with results; these suites do not establish latest-main integration.

This acceptance covers renderer data flow, not Host pagination serialization,
native scrolling/hit testing, a live background bubble or model initiative
quality. Those remain separate acceptance surfaces; offline success does not
authorize attaching to or restarting an existing instance.

## Candidate test entry points (not executed here)

With dependencies/build outputs already prepared for that candidate, these
existing narrow commands identify the relevant suites. They are instructions
only; this documentation task does not build or run these tests. Provider
fixtures are not evidence of real-model semantic choice.

```powershell
pnpm --filter @asterdesk/desktop exec node --import ./test/helpers/test-env.mjs --test test/assistant-idle-context.test.mjs test/assistant-wake-context-launch.test.mjs test/assistant-wake-schedule.test.mjs test/assistant-wake-persistence.test.mjs test/assistant-wake-ipc.test.mjs test/assistant-wake-model.test.mjs test/assistant-wake-runtime.test.mjs test/assistant-wake-panel-browser.test.mjs
pnpm --filter @asterdesk/desktop exec node --import ./test/helpers/test-env.mjs --test test/assistant-reminder-turn.test.mjs test/assistant-reminder-intent.test.mjs test/assistant-reminder-controller.test.mjs test/assistant-reminders.test.mjs test/assistant-reminder-delivery.test.mjs test/assistant-execution.test.mjs test/tool-message-detail.test.mjs test/assistant-execution-tool-details.test.mjs test/assistant-execution-tool-details-browser.test.mjs
pnpm --filter @asterdesk/agent-runtime exec vitest run src/assistant-prompt.test.ts src/assistant-time-prefix.test.ts src/assistant-wake-context.test.ts src/assistant-wake-context-runtime.test.ts src/assistant-wake.test.ts src/assistant-wake-http.test.ts src/assistant-wake-failure.test.ts src/assistant-wake-sidecar.test.ts
pnpm --filter @asterdesk/shared exec vitest run src/assistant-wake-failure.test.ts
cargo test -p host-core --locked assistant_wake
# Set ASTERDESK_HOST_BIN to the exact-candidate binary before these commands:
node scripts/e2e-assistant-reminder-intent.mjs
node scripts/e2e-assistant-wake.mjs
```

The Host scripts use their own isolated Host/disposable data, not a paid model
or running native app. The reminder-intent script checks actual trusted-owner
provenance through Main without notification dispatch. Record exact results
when run; do not label test availability as a pass.

See [IPC](spec/03-runtime/01-ipc-protocol.md#personal-assistant-scheduled-wake),
[runtime](spec/03-runtime/02-agent-runtime.md#personal-assistant-scheduled-wake)
and [E2E acceptance](spec/06-delivery/04-e2e-test-plan.md#e2e-assistant-scheduled-wake).
