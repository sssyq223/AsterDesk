# Compaction transcript presentation

This contract supplements `01-ipc-protocol.md` and governs the display position,
not the checkpoint boundary used to construct model context.

`ContextCompactionProgress` is `{ version: 1, id, throughMessageId, phase, attempt }`.
The phase is `running`, `failed` or `interrupted`; attempt is a positive integer.
The first start captures the current durable tail. Failure, interruption and later
retries retain both ID and anchor, even after more messages arrive. A successful
checkpoint ends this cycle; the next compaction creates a new slot.

`compaction_start.progress`, `compaction_end.progress`,
`AgentStatus.compactionProgress` and `SessionDetail.compactionProgress` are optional
additive protocol-v11 fields. Host-owned `session.setCompactionProgress` accepts
`{ sessionId, progress }`, is internal maintenance rather than a model tool, and
rejects a changed pending identity/anchor. Writes with an older attempt are ignored.
The host persists the versioned slot using its existing KV table, without a schema
version change. Startup converts running slots to interrupted. Deletion clears the
slot; transcript replacement clears it if its anchor was removed.

Successful checkpoints persist `details.presentation: { id, throughMessageId }` and
clear the matching pending slot. Display preview reads retain these small fields.
The top-level checkpoint boundary remains the actual covered tail and can differ
from this display anchor. UI marks carry that actual boundary separately as
`contextThroughMessageId` for usage accounting. Neither pending progress nor display metadata enters
model history. Existing checkpoints without these fields remain readable. A fork
remaps completed display anchors, but starts with no unfinished operation.

The renderer displays the start row immediately, then updates that exact row on
failure, retry and success. While an assistant turn is running, the row remains
visible when its duration disclosure is collapsed, alongside streamed text,
tools and decisions. After the turn settles, the row follows the duration
disclosure and is hidden when it is collapsed. A checkpoint the loaded page no
longer covers stays readable above that page in checkpoint order instead of
disappearing; loading older pages restores its exact slot. The row reserves one line at all
widths and truncates text with an accessible full label. Completion enables the
summary dialog; no second compaction activity row is needed. Pending marks must
not affect context token counts or completed generation totals. Late
session/status snapshots cannot reopen a completed row, roll back attempts, or
move the anchor. Message and compaction projections must paint together.

Validation: `node scripts/e2e-compaction-presentation.mjs` uses the real event
store, transcript tree, scroll hook, CSS and Electron with a fresh temporary
profile. At 1100px and 420px it checks DOM identity, one row, fixed height and
unchanged following-text position through failure, retry, completion and a stale
start. Runtime and host tests cover actual retry coverage, restart, append cleanup,
fork remapping and truncation. No real model calls or production profiles are used.
