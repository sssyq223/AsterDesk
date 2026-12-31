# Exec cache-prefix investigation

## Scope and reproduction

Base: `9a956c4bb807cc3b667b4aa4ca39f46fc1f9a4d5` (`origin/main`).
Experiment snapshot: the then-uncommitted `fix/exec-cache-prefix` worktree.
Environment: Windows, Node 25.4.0, pnpm 11.18.0, Pi SDK 1.10.0.

The offline runtime regression failed before the fix: after the fourth
consecutive exec read, the earliest tool result changed from a 1,200-character
projection to 500 characters as it left the newest-three set. Tool definitions
and the system message stayed identical. The native read result was immutable;
the outbound request reducer rewrote it. This establishes one client-side
cause, not the cause of every cache miss in historical user sessions.

The session-owned reducer now remembers per-result text caps, including
results initially below their cap. Exact source replacement or removal
retires the decision. The 240-character emergency pass, stricter error caps,
authentic instruction receipts and compaction safeguards remain active.
No transcript, storage, IPC or permission format changes.

## Authorized live comparison

Both arms used the real DesktopAgentRuntime, Pi Responses adapter, QuickJS
exec worker and synthetic Host read edge. Provider credentials stayed in
memory. No historical conversations were sent. The working route was the
existing GPT relay's `/v1/responses` endpoint with `gpt-6.1-sol`; Astra attempts
returned HTTP 404 and do not contribute to the cache comparison. Network
setup/failed attempts and a preliminary successful short-output probe are
excluded from the measured arms.

Each arm ran three user turns, six successful model requests and three actual
exec reads. Each response was capped at 384 tokens. Both arms produced 126
output tokens in total. An artificial 80K-token usage ledger triggered the
production pressure path without sending an 80K-token prompt. Actual input
was approximately 11.4K–11.9K tokens per request. Synthetic seed tool results
were long enough to cross the reducer's moving age boundary. This is a
targeted pressure experiment, not a natural long-session benchmark.

The legacy arm used the original stateless reducer; the fixed arm used the
session-owned reducer. Each arm had a fresh session/cache key and a distinct
leading synthetic experiment ID to avoid sharing the other arm's prefix.
Both used identical tool schemas, prompt lengths, tool behavior and instructions.
The adapter already emitted `prompt_cache_key`; no affinity change was needed.

| Request | Phase | Legacy uncached / cache-read | Fixed uncached / cache-read | Shared messages, legacy / fixed |
| --- | --- | --- | --- | --- |
| 1 | Cold, select exec | 11,431 / 0 | 11,431 / 0 | 0/0 of 0 |
| 2 | After exec | 3,132 / 8,320 | 137 / 11,392 | 3/10 of 10 |
| 3 | Next user turn | 127 / 11,392 | 204 / 11,392 | 12/12 of 12 |
| 4 | After exec | 3,220 / 8,320 | 266 / 11,428 | 5/14 of 14 |
| 5 | Next user turn | 215 / 11,392 | 235 / 11,526 | 16/16 of 16 |
| 6 | After exec | 3,308 / 8,320 | 266 / 11,593 | 7/18 of 18 |

All cache-write counters were zero. Rates are token weighted:
`cacheRead / (uncachedInput + cacheRead + cacheWrite)`.

| Measurement | Legacy | Fixed |
| --- | ---: | ---: |
| After-exec requests only | 72.10% | 98.09% |
| All six requests, including cold start | 69.02% | 82.05% |
| Uncached input total | 21,433 | 12,539 |
| Cache-read total | 47,744 | 57,331 |

Uncached input decreased by 41.5%, although the fixed arm retained slightly
more context. The fixed arm preserved every preceding request message.
This one paired run cannot estimate long-session average gains, gateway
routing effects, cache TTL behavior or other dynamic prompt/tool changes.
First crossing the reduction threshold and genuine emergency trimming can
still change prefixes. Projection decisions are ephemeral across restart.

## Validation

- Red/green public runtime regression: `src/exec/cache-prefix.test.ts`.
- Nine runtime suites passed, 592 tests; two additional reducer edge tests
  then passed in the 15-test reducer suite.
- Shared/runtime build, runtime typecheck, repository lint and diff whitespace
  checks passed.
- `node scripts/e2e-exec.mjs` passed read orchestration and Stop/recovery
  using the standalone bundle/worker/WASM with offline external edges.
- No Electron/UI attachment, `verify:ui:*`, Rust rebuild or full workspace
  test run: no UI, Rust, storage or public-contract behavior changed.
- These results were recorded before delivery commits. Subsequent delivery
  follows the user's explicit instruction to combine both cache changes,
  validate locally and fast-forward `main` with `[skip ci]`.

Reproduction entry point: `scripts/probe-exec-cache.mjs` (see runtime README).
Never commit the local credential-resolution launcher or resolved secrets.
