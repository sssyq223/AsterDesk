# Compaction transcript presentation

This contract supplements `01-ipc-protocol.md` and governs the display position,
not the checkpoint boundary used to construct model context.

## Summary reader

The Desktop compaction receipt opens a wide, viewport-bounded summary dialog.
Its reader uses the existing safe Markdown renderer with diagrams disabled; it
never rewrites, summarizes, or persists a modified version of the checkpoint.
Reading and Markdown-source views share the exact original summary string.
Source view renders text, not HTML.

When the rendered document contains multiple headings, an outline preserves
heading order and nesting. Selecting an entry scrolls to and focuses its heading;
duplicate heading labels have distinct targets. Wide layouts place the outline
beside independently scrollable content. Narrow layouts stack a bounded outline
above the content. Long inline paths wrap, fenced code and wide tables scroll
horizontally, and table cells retain readable widths without expanding the dialog.
Task checkboxes sit beside the first line. Text, emphasis and inline code wrap
together in the remaining width, with nested tasks below their parent text.
These styles are scoped to the summary reader, not ordinary chat Markdown.
Existing fallback notices, receipt metadata, backdrop dismissal, Escape handling,
and blocking-overlay ownership are preserved.

Regression acceptance: open a summary with nested/duplicate headings, a long
path, fenced code and a wide table; follow an outline entry and verify focus;
switch to source and verify exact text; return to reading and verify navigation;
repeat at narrow width and verify the page and dialog do not overflow. Verify
heading-free summaries omit the outline and updated summaries replace its targets.

`ContextCompactionProgress` is `{ version: 1, id, throughMessageId, phase, attempt, startedAt? }`.
The phase is `running`, `prepared`, `failed` or `interrupted`; attempt is a positive integer.
`startedAt` is the current attempt's ISO start timestamp, renewed on every retry
and preserved by host persistence and progress-to-mark projection. It is optional
for compatibility with older progress records; no database migration is needed.
The first start captures the current durable tail. Failure, interruption and later
retries retain both ID and anchor, even after more messages arrive. A successful
checkpoint ends this cycle; the next compaction creates a new slot.

`compaction_start.progress`, `compaction_end.progress`,
`AgentStatus.compactionProgress` and `SessionDetail.compactionProgress` are optional
additive protocol-v11 fields. Host-owned `session.setCompactionProgress` accepts
`{ sessionId, progress }`, is internal maintenance rather than a model tool, and
rejects a changed pending identity/anchor. Writes with an older attempt are ignored.
Within one attempt, running cannot replace prepared, and neither running nor
prepared can replace failed/interrupted. Installed receipts dominate all progress.
The host persists the versioned slot using its existing KV table, without a schema
version change. Startup converts running and prepared slots to interrupted because
prepared drafts exist only in runtime memory. Deletion clears the slot; transcript
replacement clears it if its anchor was removed. The new prepared enum value
requires coordinated runtime/host/renderer deployment; older hosts reject it.

Successful checkpoints persist `details.presentation: { id, throughMessageId }` and
clear the matching pending slot. Display preview reads retain these small fields.
The top-level checkpoint boundary remains the actual covered tail and can differ
from this display anchor. UI marks carry that actual boundary separately as
`contextThroughMessageId` for usage accounting. Neither pending progress nor display metadata enters
model history. Existing checkpoints without these fields remain readable. A fork
remaps completed display anchors, but starts with no unfinished operation.

For automatic compaction, the renderer displays the start row immediately, then updates the same logical
row on failure, retry and success, retaining its compaction ID. Live marks
(`phase` is running, prepared, failed or interrupted) stay inside their assistant turn.
A live mark whose anchor is the prompt that opened its turn takes that turn's
`parts[0]` slot, the same slot its completed form uses, so the row holds one
position instead of standing above the duration header while it runs and moving
inside once the checkpoint completes.
Pending rows remain visible with the duration disclosure collapsed, alongside
streamed text, tools and decisions. Running and prepared rows remain visible at
that same anchor even after the turn settles. Installation keeps the receipt
visible at its original position while the conversational turn is active, including
between tool groups. Only after that turn settles does a collapsed process hide the
receipt; expanding reveals it in order. Remounting preserves these visibility rules.

Background preparation alone leaves the active turn status unchanged. When a
request must wait for an unfinished checkpoint, publish the compacting phase
until the wait settles. Use the existing progress row and suppress the
preparing label. A later activity or cancellation takes precedence.

While manual or automatic compaction is running, its status label uses the
running-command text sweep. Details remain static; terminal phases have no sweep.
Reduced-motion preferences disable the animation.
Running automatic rows show elapsed time using the same localized duration format
as manual compaction and refresh once per second. The clock uses `startedAt`, not
mount time, so returning to a session continues the actual attempt duration. A
retry resets elapsed time without moving or duplicating the row. Preparation,
failure, interruption, completion and unmount dispose the refresh timer. Missing
or invalid start timestamps retain the untimed running label; future starts clamp to zero.

Only successful background summary generation for the current non-aborted job
changes progress to `prepared`. Runtime persists the same identity/anchor/attempt
and publishes it via `status.compactionProgress`. Live prepared status additionally
carries optional `preview: { summary }` for a read-only viewer. Once available, the
row uses the completed automatic label (Chinese: "上下文已自动压缩") and opens that
exact summary on click, without a clock or running animation. Its phase remains
prepared/pending for folding. This does not install a checkpoint, advance generation,
change the context ledger, emit successful `compaction_end`, or add content to a
model request. Installation at the existing safe boundary emits the normal receipt
and replaces the preview in an open reader without remounting the anchored row.

The preview is memory-only: progress writes explicitly omit it, restoration and
terminal/retry transitions invalidate it, and no restart can apply it as a draft.
Durable prepared echoes without a preview preserve same-attempt live enrichment;
terminal attempts and installed receipts win over late previews. Session re-entry
can recover it from live status, not from the durable pending slot. A prepared slot
without live preview retains the untimed waiting label and disabled viewer.
Automatic/manual initiation and running labels, duration formatting and folding
rules remain unchanged.
Conversational settlement must not hide ongoing work or infer preparation success.
Renderer merges monotonic progress independently of stale turn/status gates without
reviving activity, changing turn identity or overwriting the context ledger. A late
running/prepared frame cannot revive a completed or interrupted operation.

Manual `/compact` remains a foreground awaited operation, including reuse of any
prepared background summary. Admission immediately clears its submitted draft
and displays a session-scoped pending indicator before the runtime start event.
A busy rejection shows feedback and preserves the draft. Admission and runtime
progress share one elapsed indicator at the transcript tail. The indicator keeps
its DOM node and admission timestamp until settlement; a start event attaches the
compaction identity without inserting a second live row inside historical content.
An adopted background slot retains its durable ID/anchor in the store. Only its
unfinished historical presentation is deferred while the manual admission owns it.
Completion or failure restores the ordinary anchored receipt/progress projection.
Manual progress may carry the previous settled conversational turn ID; accepting
it must preserve that turn's terminal result rather than reopen the conversation.
The process retains the reader's folded or expanded choice throughout admission,
progress and completion, including restored sessions without an in-memory terminal
result. A manual compacting activity is not a conversational running signal even
if its idle status still carries an old turn ID after the completion event.
An error-only assistant response still owns a turn process and its historical
request duration. Its structured error card stays outside that process, with a
distinct render identity. Manual admission and progress do not restart this
clock; the manual indicator stays after the answer/error card. Successful manual checkpoints store `details.manual: true`. Their receipt uses
the completed coverage boundary even when a retry adopted an older slot, stays
outside the process after the answer or error card, and retains its manual label
on reload. Its Chinese completed label is "上下文已手动压缩"; initiation and
running text are unchanged. Manual admission suppresses previous-turn file counts in the composer.
Automatic and unmarked legacy terminal checkpoints join the next user-triggered assistant process even when a separate
error card sits between the two turns. The previous failed duration remains
visible after that continuation starts.
The mobile process metric retains an empty terminal error as the reply boundary,
so earlier progress text remains a process step, matching Desktop. The empty
error itself contributes no step; a later successful reply remains the final
answer. This projection does not change persisted messages or runtime status.
Old progress must not take ownership of a newer running turn. Manual completion
or request settlement releases the pending/busy state only for its owning session
and operation, even if no start/end event arrives. Failure preserves queue pause
and error feedback. A delayed API response must not settle a newer turn.
A new user-message boundary relinquishes the old admission before `agent_start`
arrives. Superseding work interrupts only the old request's running row, so an
outstanding API failure cannot pause the new turn or leave a live progress row.
For automatic and legacy receipts, a completed mark (no `phase`) anchored to a user message immediately followed
by an assistant turn is inserted at `parts[0]` of that turn. A completed mark
anchored to the last message part or last activity item of a turn moves to
`parts[0]` of the next assistant turn, crossing the intervening user message.
The row belongs to the turn triggered by that next user message and follows its
duration disclosure: it is hidden while the settled process is collapsed and
visible when expanded. If no following assistant turn is present, the completed
row remains a standalone entry after its original anchor. Anchors in the middle
of a turn keep their chronological position inside that turn. Live marks
(`phase` is running, prepared, failed or interrupted) remain in the anchored turn and do
not move. This is display-only: neither the durable checkpoint boundary nor the
presentation anchor changes. Multiple rows retain message order, and rows sharing
a boundary retain checkpoint order without duplication. A checkpoint the loaded
page no longer covers stays readable above that page in checkpoint order instead
of disappearing; loading older pages restores its exact slot. The row reserves
one line at all widths and truncates text with an accessible full label.
Completion enables the summary dialog; no second compaction activity row is
needed. Pending marks must not affect context token counts or completed
generation totals. Late session/status snapshots cannot reopen a completed row,
roll back attempts, or move the anchor. Message and compaction projections must
paint together.

Validation: `node scripts/e2e-compaction-presentation.mjs` uses the real event
store, transcript tree, scroll hook, CSS and Electron with a fresh temporary
profile. At 1100px and 420px it checks DOM identity, one row, fixed height and
unchanged following-text position through failure, retry, completion and a stale
start. Runtime and host tests cover actual retry coverage, restart, append cleanup,
fork remapping and truncation. No real model calls or production profiles are used.
