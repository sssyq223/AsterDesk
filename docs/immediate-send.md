# Desktop immediate send (custom build)

**Send now** and **Ctrl/Cmd+Enter** submit user steering to the observed running turn through the existing `agent.steer` channel. They do not call abort, stop, graceful stop, cancel tools/delegates, or restart the turn. Ordinary Enter queues the next turn. Idle immediate input uses normal prompt submission. IME confirmation wins over every shortcut; explicit Ctrl/Cmd+Enter wins over autocomplete, whereas ordinary Enter can accept a completion. Alt+Enter remains compatible steering.

## Acceptance, ordering and recovery

- The renderer shows the selected message in the transcript optimistically, with a stable ID shared by the Host, IPC, runtime echo and durable transcript. Echoes replace the same row instead of adding another. The selected queue row shows in-flight feedback even when it is not the head.
- A composer draft is cleared only after immediate input is accepted into the durable queue/steering path; rejected admission preserves text and attachments. Newer typing is not erased.
- Host admission serializes immediate messages FIFO and excludes normal draining during delivery. Duplicate clicks do not dispatch twice. The original queue row, order and structured attachments remain until steering is acknowledged and durable removal succeeds.
- A known refusal (ended/missing target or unavailable steering) retains normal queued input and reports the fallback. It never steers a newer turn. Missing observed IDs while busy are not inferred from a newer status.
- Acceptance cannot be undone. If durable removal fails after acceptance, the original row and an in-process delivery receipt remain, with explicit cleanup feedback. Retry only completes removal; it does not inject another message. Normal draining is gated while accepted rows await cleanup.
- An unknown transport outcome also gates dispatch until an explicit same-ID/same-target retry reconciles the runtime receipt. Runtime receipt lookup precedes live-turn checks, so a lost acknowledgement can be retried after that turn ends without replaying it.
- The legacy promoted-block path uses the same unknown-acknowledgement gate and explicit receipt retry, including after turn end. Renderer retries preserve an existing confirmed echo and retract only a newly inserted optimistic object on failure.
- Legacy priority is ordering, not evidence of delivery: unsent/promoted rows (including restored priority-only records) can be canceled or edited, and immediate-send retries remain available. Edit waits for successful Host removal before restoring the captured text/attachments; rejection retains the row, and typing during removal is never overwritten.
- Host `queueStatus` distinguishes queued/promoted, sending, ambiguous ACK and accepted-delivery cleanup. Sending/ambiguous/accepted rows cannot be retracted; accepted retries only clean up the queue copy, never cancel collaboration content or replay input. Renderer `sendingNow` always clears in `finally`, independently of receipt guards. Drag boundaries/order are unchanged.
- Receipts used for pending cleanup/unknown acknowledgement reconciliation are process-local. This is not a distributed crash-recovery transaction across Host, sidecar and transcript storage; restored queues retain the existing held-until-controller policy.
- Pending Plan approval and tool permission checks remain in force; steering never grants approval or changes the running turn's permission mode. Native read-only sessions reject steering. Queue drag/reorder and the Desktop capacity of 100 remain unchanged.

## Model boundary and limitations

An external model cannot receive extra text inside an already transmitted request. The current request/tool execution finishes without cancellation; the SDK consumes steering on the next model-request boundary of the **same runtime turn**. If the last response finishes while steering is pending, the runtime continues that turn to consume it. There is no promise of immediate provider reaction or fixed latency. Task delegates keep running.

## Regression evidence

- `packages/agent-host/src/agent-host.test.ts`: stable active turn, zero stop/abort calls, FIFO, duplicate clicks, attachments, persistence cleanup retry, ambiguous acknowledgement retry, missing/stale IDs, turn-ended race, Plan gate.
- `packages/agent-runtime/src/runtime.test.ts`: real SDK loop with a held fake-provider request, next-request FIFO steering, one echo per ID, receipt retry after finalization, preserved Task delegates, and explicit Stop/abort reliability tests.
- `apps/desktop/test/queue-immediate.test.mjs`: non-head optimistic feedback, ID echo deduplication, queue/steer/cleanup failures, attachments, native/Plan gates and idle/ordinary submission.
- `apps/desktop/test/composer-ime.test.mjs`: executed key handler for Ctrl/Cmd, IME, Shift, autocomplete and ordinary Enter.

Validation uses fake providers only. No real application launch/restart, packaging, commit or user credential access is required.

The existing `apps/desktop/release/win-unpacked/resources/app.asar` identifies as `0.15.1-custom.1` but still contains the old priority-lock/stop-based queue implementation. These source fixes have **not** been packaged into that artifact.
