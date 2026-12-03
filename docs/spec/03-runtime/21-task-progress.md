# 21. Task Progress

## Purpose and ownership

`UpdateProgress` is an Agent execution aid for work with several meaningful
stages. It does not grant approval, change operating mode, or replace
`SubmitPlan`/`SubmitGoal`. The runtime owns updates, shared code owns validation,
and the renderer derives a card from successful persisted tool messages. No
new database table, IPC method, or plugin permission is introduced.

`pi.task-progress` is a bundled, permission-free capability, enabled by default
for compatibility. Users control it from Plugins and may limit it to selected
projects; model choice never toggles it. Only its bundled builtin registry
identity grants the host-owned tool. Third-party plugins cannot grant the
capability by registering the same tool name. Plan, Goal, delegates and personal
assistant boundaries remain unchanged.

Disabling the capability immediately removes its tool from running sessions and
strips task-progress guidance and recovery context. Stale saved tool references
cannot write after revocation. The renderer hides active progress cards and
successful terminal progress history while the capability is disabled; it
preserves failure diagnostics, changes summaries, persisted receipts and
compaction metadata. Re-enabling restores unfinished task context and existing
history. Activation scope is applied per project.

The Agent uses the tool at task creation, stage transitions, meaningful blocks,
and settlement. Trivial answers do not need a card. Routine commands and model
tokens do not cause stage updates. Stage labels and task titles follow the
conversation language.

The tool description and Agent system guidance require creation before the first
substantive investigation or implementation call. Place `UpdateProgress` first
in that initial tool batch when possible; initially only the first stage is
`in_progress`. Do not wait for the first completed milestone. Guidance is
available without saved progress, refreshed idempotently, and removed when the
tool is unavailable. Simple questions and trivial one-step work remain exempt.
Terminal receipts remove recovery context while retaining task-start guidance.

## Tool contract

The tool is available to the parent Agent in Safe and Fast profiles only when
the bundled `pi.task-progress` capability is enabled for the active project. It
is absent in Plan/Goal and research delegates. Its input is:

```ts
{
  taskId?: string;
  title?: string;
  steps?: { id: string; label: string;
    status: "pending" | "in_progress" | "completed" | "blocked" }[];
  status?: "active" | "blocked" | "completed" | "cancelled";
  reason?: string;
  newTask?: boolean;
}
```

Creation requires a title and 1-16 stages with unique stable IDs. There can be
at most one `in_progress` stage. Updates replace the full stage array when
provided and otherwise preserve it. A blocked stage cannot be presented as an
active task. A completed task requires every stage to be completed. Blocked and
cancelled tasks require a reason. Validation failures preserve the last valid
snapshot. The runtime generates the task ID and timestamp.

An unfinished task keeps its ID across later user turns, retries and explicit
"continue" requests. An omitted ID reuses that task; a supplied stale ID is
rejected. `newTask: true` explicitly starts independent work, requiring a reason
when it replaces unfinished progress. In that case, the successful result
atomically records the previous task as `cancelled` with that reason, followed
by the new task snapshot. Terminal tasks cannot be reopened using their old ID;
a later independent task receives a new ID.

Each successful call returns a complete `kind: "task_progress", version: 1`
snapshot, including `taskId`, `title`, `status`, `steps`, optional `reason`, and
`updatedAt`. A replacement result contains both validated snapshots as ordered
text blocks in one ordinary tool result; consumers fold all blocks and use the
last snapshot as current. Assistant prose, tool arguments, partial/error/denied
results and child-agent rows cannot replace task state. A transcript without
valid progress stays unchanged.

## Recovery and runtime state

A normal turn ending, cancellation of model streaming, a transport error or a
process restart never marks unfinished stages complete or invents task failure.
The card combines the stored task state with the session's live execution state:
it can show running, waiting or interrupted without changing stage completion.
A pending permission, question, or Plan approval for the current session projects
`awaiting`. Other sessions, empty queues, and settled approvals do not. This
presentation state neither updates the saved snapshot nor grants approval.

Runtime history import and context compaction preserve the latest valid
snapshot. Before a later user prompt, unfinished progress is provided as
structured recovery context. The model must verify the outcome at the
interruption point before marking a stage completed or repeating a write.
The snapshot is execution context, not new user authorization.

Checkpoint metadata stores the validated snapshot in `details.taskProgress`,
including completed/cancelled snapshots, so a restart cannot resurrect an older
unfinished task. Newer successful receipts supersede this baseline; compaction
summary prose does not supply progress state. Recovery reminders refresh at safe
turn/checkpoint boundaries, preserve transient recovery prompts until their
cleanup, and disappear after an explicit terminal receipt.

## Presentation

The composer centers a content-sized progress trigger when no changed files
exist. When both summaries are present, they remain content-sized and anchor to
opposite row edges with at least a 4px gap instead of bunching at the center or
stretching into equal columns. The expanded panel sizes to content up to 480px;
long stage labels wrap within that maximum and keep clear spacing before the
status. The collapsed trigger shows the current stage label and a compact
current-stage/total count on one line, ellipsizing only the title when needed.
The count is subdued and gently pulses while work is active; no separate
lifecycle text or four-dot effect appears beside the trigger. The accessible name
retains the localized stage, completed/total count, and state, and the expanded
panel exposes stage states plus a status/count footer.
Active snapshots omit the optional freeform reason from the live card;
blocked reasons and terminal-history reasons remain available. Either summary is centered when it is the only item, with its hover or
focus panel centered above its trigger. With both summaries present, the progress
panel follows the left trigger edge and the changed-file panel follows the right
summary edge. The changed-file hover/focus background hugs its label and counts
with the existing content insets and full summary height; the layout column stays
transparent. The progress trigger offsets its content upward by 1px within the
same height to balance visible glyph whitespace above and below the text and
icon. Both summaries use the same base font size. The progress trigger has no
chevron. Hover or keyboard focus reveals the stages above
the input. Escape, an outside click or a session change closes it. Stage labels
use primary text,
completed stages use a circled check, and actively running stages use four dots
with a 1.4-second staggered fade. Paused stages retain static icons. Disclosure
animations stay above the trigger and respect reduced motion, which also makes
the activity dots static. The layout remains usable on narrow screens and
during typing.
Stage status labels reserve only their content width, capped at 35% of the row
for long translations. Stage descriptions use the remaining width before wrapping;
short status labels must not leave a reserved empty column.
The collapsed trigger keeps its current-stage/total count visible at every
composer width; a long title yields and ellipsizes first. The count gently pulses
only while a stage is running, while lifecycle text stays in the accessible name
and expanded details.
Successful progress tools
are filtered before answer/process partitioning, so a terminal receipt after a
final answer cannot move that answer into collapsed process history.

Successful completion or explicit cancellation removes the composer card.
Terminal history for the current task remains available inside its originating
turn's collapsed process details, not as a separate row after the final answer.
Starting a newer task hides terminal cards from earlier tasks across the
transcript; only the latest task can have one terminal summary. The process
disclosure remains expandable when that summary is its only persisted detail.
Expanding the history summary reveals a framed stage card; historical snapshots
do not inherit today's running animation. The process header shows only the
latest task's completed/total stage count, including zero completed stages at
creation. It omits task titles and older task counts, even when one receipt
contains multiple tasks. Task status remains in the expanded stage card instead
of repeating in the header. It never displays a tool-call or receipt count.
Repeated receipts replace the current task's summary without increasing stage
completion. Pending, invalid, failed, denied, and subagent receipts cannot
replace accepted snapshots. Failed receipts retain their tool details.

## Acceptance

Cover create/update/stop/reload/continue/complete through real runtime and
component entry points, mocking only model/host boundaries. Verify invalid
updates, stale IDs, session isolation, Plan/Goal exclusion, compaction recovery,
keyboard/outside dismissal, and historical disclosure. See
[task-progress scenarios](../06-delivery/04-e2e-test-plan.md#task-progress-card-and-resumption).
