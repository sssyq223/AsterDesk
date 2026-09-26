# F005: Context Reduction and Memory Decay

Status: **In Progress**  
Branch: `feat/async-context-compaction`  
Depends on: F001 asynchronous context compaction

## Goal

Keep the prompt sent to the provider bounded without deleting the durable
transcript, and keep repeated checkpoints from growing by copying every old
detail into the next summary.

F001 solved the scheduling problem: a checkpoint can be prepared in the
background while the current turn continues. F005 adds the content policy that
decides what each request and each new checkpoint actually needs.

## Delivery stages

### Stage 2A: request-local reduction

Implemented in the current branch:

- Start reduction before the hard limit, at a pressure threshold.
- Shorten stale tool results while keeping the newest few results readable.
- Use a smaller cap for old error output.
- Remove private assistant thinking blocks from the request copy when needed.
- Preserve tool call ids and message order so the provider conversation remains
  valid.
- Keep the durable transcript unchanged.
- Expose durable and request-side token diagnostics through `AgentStatus`.

The reduction is intentionally bounded. It does not remove user messages,
assistant visible text, or tool call arguments in this stage.

### Stage 3A: bounded summary memory decay

Implemented in the current branch:

- Tell the summary model to rewrite the prior summary instead of blindly
  appending to it.
- Preserve goals, constraints, decisions, blockers, exact paths and next steps.
- Remove resolved errors, repeated narration and stale tool output.
- Bound the carried previous summary before the next summary request.
- Bound the stored summary after generation as a final safety guard.
- Record the summary policy and before/after character counts in checkpoint
  details.

## Remaining work

- Compare provider-reported input tokens with the local durable estimate across
  the same long-session fixture.
- Add a UI inspector row for durable tokens, request tokens, and reductions. (Implemented.)
- Add provider-backed quality fixtures proving that important decisions survive
  three or more compaction generations.
- Decide whether durable reduced artifacts need an archive for debugging.
- Tune the caps per model family after measuring real tool-heavy sessions.

## Invariants

- Request-local reduction never mutates `fullEntries` or the persisted
  transcript.
- Tool-result ids, call ordering, and the latest user request remain intact.
- A summary generation cannot make the stored summary exceed its bounded
  policy merely because the previous summary was large.
- A failed summary still uses the existing retained-tail recovery path.
- The hard context boundary and background compaction behavior from F001 stay
  unchanged.

## Verification checklist

- [x] Reduction starts before the hard boundary.
- [x] Stale tool results are shortened without changing message count.
- [x] Private thinking blocks are removed only from the request copy.
- [x] Summary instructions explicitly permit stale-detail removal.
- [x] Carried and stored summaries are bounded.
- [x] Runtime typecheck passes.
- [x] Five request-reduction unit tests pass.
- [ ] Provider-token comparison fixture.
- [x] Runtime fixture proves an oversized summary is bounded and annotated.
- [x] UI inspector exposes durable/request tokens and reduction counts.
- [ ] Provider-backed multi-generation quality fixture.

## Verification log

| Date | Check | Result |
| --- | --- | --- |
| 2026-09-26 | Runtime typecheck | Passed |
| 2026-09-26 | Runtime and request-reduction tests | 229 passed |
| 2026-09-26 | Latest-turn context inspector tests | 8 passed |
| 2026-09-26 | Desktop context-compaction contract tests | 13 passed |
| 2026-09-26 | Desktop full typecheck | Still blocked by existing missing workspace package build artifacts; no errors in updated renderer files |
