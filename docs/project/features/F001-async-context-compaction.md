# F001: Asynchronous Context Compaction

Status: **In Progress**  
Branch: `feat/async-context-compaction`  
Baseline: `v0.15.1-custom.5`  
Owner: AsterDesk maintainers

## Problem

When a long conversation reaches the model context limit, AsterDesk currently
performs the model-backed compaction as part of the next turn boundary. The
user can therefore wait for the summary request before the conversation can
continue. Tool output and error text also consume context even when they are
no longer useful to the next request.

The target behavior is:

1. A conversation keeps accepting the current work while a checkpoint is
   prepared in the background.
2. The checkpoint is installed only at a safe continuation or idle boundary.
3. Messages created after the checkpoint snapshot are retained as a live tail.
4. If the background request fails or is cancelled, the original transcript
   remains usable and no messages are lost.
5. Before each model request, stale bulky tool output can be reduced for that
   request without rewriting the durable transcript.

Chord is a reference for this split. Its documentation describes fast,
deterministic request reduction as a first line of defense and durable
checkpoint compaction as the deeper pass. It also starts threshold compaction
in parallel with the request and applies the result at a continuation barrier.
See the [Chord context-management documentation](https://github.com/keakon/chord/blob/main/docs/context-management.md)
and [performance notes](https://github.com/keakon/chord/blob/main/docs/performance.md).

## Scope

### In scope for F001

- A background compaction job keyed to a transcript generation.
- A safe install step that atomically replaces the compacted prefix and keeps
  the tail appended after the snapshot.
- Coalescing duplicate requests while a job is already running.
- Cancellation and failure handling that leaves the old context available.
- Runtime events and a small status surface so the UI can show background
  progress without blocking the composer.
- Tests for concurrent input, stale results, failure, cancellation, and tail
  preservation.

### Deferred to F005

- More aggressive request-time reduction rules for individual tool types.
- Durable reduced-artifact archives and content-addressed recovery files.
- Multi-round memory decay and policy for which historical facts become stale.

### Out of scope

- Long-term user memory across sessions (F002).
- SideAsk branches (F003).
- A new release version or installer build.
- Changes to the persisted transcript schema unless the current schema cannot
  represent a checkpoint generation safely.

## Current AsterDesk implementation

The existing runtime already has the important durable pieces:

- `packages/agent-runtime/src/runtime.ts` owns compaction state,
  `ContextCompactionRecord`, retained tails, abort handling, and compaction
  events.
- `packages/agent-runtime/src/session-context.ts` rebuilds the model context
  from the latest checkpoint and the retained tail.
- `packages/agent-runtime/src/compaction-summary-input.ts` and
  `compaction-request.ts` build the summary request.
- `packages/shared/src/types/sessions.ts` carries the persisted checkpoint
  contract.

The main gap is scheduling: `runCompaction()` is awaited by the turn-boundary
path. F001 should first separate **prepare** from **install**, then allow the
prepare phase to run in parallel with eligible work. The install phase remains
serialized with transcript mutation.

## Proposed design

### 1. Snapshot

At the context-pressure threshold, capture:

- session id;
- transcript generation;
- last included entry id;
- model/provider identity;
- the prepared compaction input;
- an abort controller;
- a promise for the summary result.

The snapshot is immutable. New user messages, tool calls, and assistant
output append after it; they do not mutate the compaction input.

### 2. Background prepare

Run the existing summary request against the immutable snapshot. The active
turn continues unless the provider has already rejected the request for an
oversized context. At most one job is active per session. A later threshold
crossing coalesces onto the existing job instead of starting another request.

### 3. Safe install

Before the next model request, after a tool batch, or when the session becomes
idle, check the result:

- If the transcript generation still matches the snapshot, install the
  checkpoint directly.
- If the generation advanced, rebuild the live tail from entries after the
  snapshot and install the same checkpoint plus that tail.
- If another checkpoint was installed first, discard the stale result.
- If preparation failed, emit a failure event and keep the previous context.

The install must be atomic from the runtime's point of view: observers see
either the previous checkpoint or the new checkpoint with its complete tail.

### 4. Request reduction

Before preparing any model request, apply deterministic, non-persistent rules
to stale tool output and known noise. The reduction result is request-local;
the full transcript remains available for reopening, export, or a later
checkpoint. This keeps ordinary turns fast while the background summary is
being prepared.

### 5. User-visible behavior

- The composer remains usable while background preparation is running.
- The session may show a compact “Preparing context” status row.
- The row must not steal focus, stop typing, or create a duplicate user
  message.
- A failed background job is recoverable through the next threshold crossing
  or manual compaction.

## Invariants

- No transcript entry is deleted by the background worker.
- A checkpoint can only be installed for the session and generation it was
  prepared from, or with an explicitly rebuilt tail.
- A stale result can never overwrite a newer checkpoint.
- A compaction failure never blocks a request that still fits the model limit.
- A hard context overflow still forces a synchronous recovery before retry.
- Manual compaction keeps its current explicit behavior until the new worker is
  proven.

## Implementation checklist

- [x] Add a per-session `CompactionJob` state with a snapshot boundary and
      promise result.
- [x] Split the existing checkpoint path so preparation can run separately
      from installation.
- [x] Start background preparation at the soft threshold without marking the
      active turn as busy.
- [x] Add a continuation-barrier hook that installs a ready result.
- [x] Rebuild and preserve the live tail when the generation advanced.
- [x] Coalesce, cancel, and discard stale jobs deterministically.
- [x] Add a bounded first request-local reduction pass for stale tool output and
      private thinking blocks; extended policy remains in F005.
- [x] Add runtime tests for non-blocking preparation and tail preservation.
- [x] Mark background compaction lifecycle events so the renderer and tray do
      not treat preparation as a busy user turn.
- [x] Add renderer coverage for non-blocking status and composer focus at the
      source-contract level; full desktop typecheck remains blocked by missing
      workspace build artifacts in the current checkout.
- [ ] Update the changelog and release notes only after verification.

## Acceptance tests

1. A context threshold crossing starts a background job and the current turn
   continues producing tool and assistant events.
2. A user message submitted while the job runs is included after the installed
   checkpoint and is not duplicated.
3. A ready job installs at the next safe barrier with the summary followed by
   every entry created after the snapshot.
4. A stale job result is ignored after a newer checkpoint or session switch.
5. Cancellation and provider failure leave the prior context and transcript
   usable.
6. Request-local reduction lowers the next prompt size without changing the
   saved transcript.
7. A provider hard-limit error still performs recovery before retrying.
8. The composer remains focused and accepts typing throughout background
   preparation.

## Risks and decisions to review

- **Cache reuse:** changing the prefix at install time can reduce provider
  cache hits. Preserve stable system/tool prefixes and only replace the
  compacted conversation range.
- **Summary freshness:** a summary can finish after new tool output arrives.
  The generation check and live-tail rebuild are mandatory.
- **User trust:** the transcript must remain inspectable even when the model
  receives a reduced request. Durable history and request-local reduction must
  stay separate.
- **Architecture:** if the worker requires a new cross-process persistence or
  event contract, record that decision in an ADR before changing the boundary.

## Verification log

| Date | Check | Result |
| --- | --- | --- |
| 2026-09-24 | Reviewed Chord context-management and performance docs | Reference behavior captured |
| 2026-09-24 | Inspected AsterDesk runtime compaction path | Existing durable checkpoint path confirmed; scheduling gap identified |
| 2026-09-26 | Added background checkpoint preparation and safe installation | Runtime implementation complete for the first F001 slice |
| 2026-09-26 | `pnpm --filter @asterdesk/agent-runtime typecheck` | Passed |
| 2026-09-26 | `pnpm --filter @asterdesk/agent-runtime test -- runtime.test.ts` | 223 passed |
| 2026-09-26 | Agent-runtime suite excluding unrelated native fork fixture test | 611 passed |
| 2026-09-26 | Background `compaction_start` carries `background: true` | Renderer and tray busy-state handling updated; 13 source-contract tests passed |
| 2026-09-26 | `pnpm --filter @asterdesk/desktop typecheck` | Blocked by existing missing workspace package build artifacts; no errors remain in the updated event-slice path |
| 2026-09-26 | Request-local reduction and bounded summary memory decay | 5 reduction tests passed; summary output and carried summaries are capped and stale details are explicitly pruned |
