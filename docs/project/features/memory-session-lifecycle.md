# Main-model memory lifecycle

## Scope

This increment adds opening, in-progress and handoff guidance to authorized Agent-mode model requests. It does not introduce a database, background summarizer, history scan, compaction extraction or post-compaction recovery. It reuses existing Host authorization, scoped tools, bounded directory injection and revision checks.

The pre-development baseline is `ff236dd24891500310a3da83eec504b8445eded9` on `feature/agent-memory`, pushed before this change.

## Lifecycle

- Opening: consult the bounded directory before substantive work dependent on earlier tasks. Read only relevant constraints, decisions, handoffs and verified fixes. Do not reread unchanged records each turn or search entire transcripts. Small talk and self-contained questions need no memory pass.
- During work: selectively persist accepted decisions, corrections, constraints and verified reusable fixes. Distinguish hypotheses and unresolved blockers from verified procedures. Lessons record trigger, supported cause, fix, evidence and applicability.
- Handoff: before a meaningful delivery or deliberate pause, save/update the task's concise daily handoff: identity/time, outcome, actual work, tests/evidence, remaining issues, next action and pending decisions. A turn ending is not completion of the durable task.
- Updates use the existing record revision as `expectedRevision`; conflicts require rereading and reconciliation. No new fact means no write. Avoid duplicate copies across scopes.

Workers own technical project knowledge in Host-bound project scope and dated handoffs in daily scope. Assistants own their session commitments and isolated daily records, use bounded task status rather than worker histories, and have no project-write authority. Global preferences save directly to the personal profile; global decisions and unresolved items still require confirmation.

## Reliability boundaries

This is main-model guidance, not a deterministic scheduler. Tools are not invoked merely by opening/closing a window. The current authorized model performs any read/write; successful writes remain governed by the existing Host implementation. A forced stop, crash or closed session cannot guarantee a final summary. Memory must never delay cancellation, initiate an additional model invocation, or silently change task status. A reported worker result must not be described as independently verified by the assistant.

Authorization remains opt-in for ordinary sessions and separately controlled for the assistant. Plan and Goal contract modes do not enable lifecycle writing; execution after the approved Agent transition can use it.

## Verification

Runtime integration tests capture actual provider requests through a deterministic fixture stream, cover worker/assistant guidance, revocation on a later prompt, read-only modes and the absence of extra post-turn/disposal model invocations. Existing active-memory tests cover fail-closed authorization and tool definitions in serialized requests. TypeScript type checking is required.

These are not live-provider behavioral tests. Acceptance still needs an explicitly enabled real session: retrieve an existing project constraint; record a verified fix during work; save a partial/completed handoff before delivery; start another authorized session for the same project and recover relevant records; verify another project does not reuse those scoped records. Test failures, interruption and pending review must not be recorded as completed work.

## Delegated-session memory selection

The matching AsterDesk Host and Session Orchestrator local revision `0.7.2-asterdesk.2` support optional `memoryEnabled` on `spawn` and `send`:

- `true` authorizes memory for the target ordinary worker, provided the user has already enabled the desktop memory master switch.
- `false` removes only that target's authorization. It does not delete stored memories.
- Omission preserves current/default authorization; it never inherits the source's memory access implicitly.
- Other actions reject the option. Use individual sends for per-target choices.
- Assistant authorization and the global switch are not changed. Existing scoped memory rules still apply.
- Host applies the authorization and creates the delivery inside one transaction. Failure rolls back session creation/delivery. A target with a running turn or pending/running collaboration delivery cannot change authorization until settled.
- The requested choice is retained with the delivery's idempotency metadata. Repeating the same receipt does not reapply authorization; changing the choice with the same key is a conflict.
- This changes authorization, not model context: disabling memory does not erase material already present in that conversation.

This increment exposes selection through the cross-session tool, not a new task-panel checkbox. It does not yet extend assistant durable task grants with a memory-selection field. Install the matching Host and plugin together; the source changes are not loaded into an already-running application automatically.

## 2026-10-26 natural-task acceptance (bounded sample)

Two already-authorized, nonproject test sessions were reused. A received an ordinary fictional project planning request with constraints, without an instruction to save memory. It produced a plan, did not implement/publish, and proactively saved daily handoff `107c3e74-4483-40bc-a6de-e782dc228ec5` (verified by the coordinating session through the memory API).

B received only the fictional project name and a normal status/next-step question, not instructions to consult memory. It correctly recovered the sandbox-address blocker, manual acceptance requirement, no real customer data, and not-yet-implemented status. B's follow-up evidence report identified a `memory_get` of the handoff in that turn; the memory record's access timestamp had advanced. This is not an independently inspected full transcript. The test record was forgotten after verification; test conversations remain visible.

Evidence: A delivery `998627b1-8988-4fe4-8319-2a7985332277`; B delivery `4ec7c8f6-05e4-442e-8857-b62621e1da1d`; evidence-only follow-up `476fc862-ff80-449c-ac16-72e387f761bd`.

Limitations: the sessions had participated in an earlier memory test. This is a natural-request sample, not clean-room proof of all-model reliability, project isolation, long-running behavior or forced-stop saving. The new `memoryEnabled` delegation option still needs packaged-app end-to-end verification after updating/restarting the matching Host and plugin.

Automated checks: 21 Host collaboration tests, 39 local plugin tests, desktop typecheck, and `git diff --check` passed. Host coverage includes explicit enable/disable, omitted choice, global-off rollback, invalid types, busy-target rejection and idempotent choice conflicts.


## Progress handoffs and read-only assistant discovery

No background consolidation, secondary model summarizer, full transcript scan or automatic completed-record deletion is introduced. Maintenance happens only in the authorized main-model turn and only for relevant records.

Use explicit concise handoff fields: Status, Done, Verified, Remaining, Blockers, Pending user decisions, Next step, Observed time. Use none only with evidence, otherwise unknown/not checked. Preserve unfinished work across updates; test success does not close pending implementation, review or user acceptance. Update the existing task/date record with expectedRevision. Missing memory is not proof of completion. When records conflict, compare evidence and observed time rather than trusting recency alone.

The session directory locates conversations; memories explain progress. The assistant may use AssistantStatus with sessionQuery and offset to locate existing contexts. Host returns at most 20 live-session metadata entries per page (identity, title, project, update time, running flag), never transcripts or a synthesized progress summary. An idle session does not mean completed work. Status questions prioritize relevant latest handoffs and unresolved items; completed history is read only when relevant.

Cross-project reading is separately opted in through activeMemory.assistantCrossProjectRead, default false. Host rechecks assistant identity, assistant memory authorization and this grant per read. memory_search/memory_recall return bounded previews; memory_get reads the selected record. The normal injected directory remains scoped and advertises the grant state. Ordinary workers retain scope isolation; assistant preferences save directly to the profile, while assistant decisions and unresolved items retain their confirmation flow. Revoking access prevents future reads, not erasure of information already in model context.

Assistant-only recent-round withdrawal is conversation editing, never rollback of task/file/memory effects. Host derives the canonical prefix, validates assistant identity, latest human message and no running turn or collaboration receipt. Desktop reloads full history for paging safety and refills supported plain-text questions. Old runtime context is discarded. Attachments and queued/pending interactions are not supported by the initial UI.

Acceptance: automated prompt injection and storage tests are not evidence that every live model reliably writes these fields. A matching rebuilt runtime is required for fresh live-provider acceptance; do not claim it from an older installed application.
