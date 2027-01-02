# Request cache diagnostics and upstream comparison

## Candidate and scope

Base: `678390a4c9955f32b0328100bd5ab25fc16553bd` (`origin/main`).
Request worktree: `fix/cache-request-diagnostics`. Changes remain uncommitted.
Environment: Windows, Node 25.4.0, pnpm 11.18.0, Pi SDK 1.10.0.
Compared upstream: `D:/pi-upstream`, `c727cbef3` (also Pi SDK 1.10.0).

The first stage adds opt-in final HTTP request diagnostics. The continuation
implements chronological in-memory system/tool updates, separate dynamic
prompt sections, checkpoint folding and compatible cached-summary lineage.
Provider capability defaults, permissions, durable formats and request headers
remain unchanged. Bounded probes test endpoint compatibility and cache behavior.
No historical conversation was sent, no live session was changed, and
credentials/custom headers stayed in memory.

## ToolSearch baseline before the continuation

The offline public runtime path is a synthetic user prompt, ToolSearch for
one fixture plugin, execution of that newly available plugin, final response,
and another user prompt. Both real Pi HTTP adapters run against a fixture
provider; only network and Host calls are substituted.

| Projection | After ToolSearch | After plugin execution |
| --- | --- | --- |
| Default Completions | Old message prefix unchanged; top-level tools change | Old prefix and tools unchanged |
| Default Responses | Old message prefix unchanged; top-level tools change | Old prefix and tools unchanged |
| Responses with native-system/additional-tools flags | First changed input item is index 0; top-level tools remain absent | Prior input prefix unchanged |

This establishes a client-side structural cache invalidation candidate on
ToolSearch. It does not prove the cause of any particular historical miss.
Default tool activation is doing its intended job: only eligible tools become
executable. Simply enabling native-tool flags is insufficient: AsterDesk's
`restoreAgentContext` / `projectHistory` folds all declarations into the
leading system message before dispatch. The adapter consequently rewrites
the leading native declaration rather than appending one after activation.

This baseline was reproduced by changing the public-runtime assertion to
require an unchanged old prefix; the native case failed before the fix.
No all-tools exposure, permission bypass or speculative native default was added.

## Upstream dynamic sections

The original local `agent-transcript.ts` handles Pi named sections, removals and
tool declarations, but `requestMessages`, `replacePrompt` and `projectHistory`
reconstruct a leading aggregate. Therefore rebuilding a prompt string alone
does not establish a cache miss: the default ToolSearch fixture actually
keeps its system/message prefix stable.

Upstream `system-transcript.ts` keeps section changes as chronological system
deltas (`syncSystemSections`), preserves their relative positions during
history rebuilding (`rebuildSystemTranscript`), and folds only at explicit
checkpoint boundaries. Its runtime composes `runtime`, activation, skills,
`context` and extension instruction sections separately. Its native journal
also preserves that sequence across restart; local history intentionally does
not persist the generated system prefix.

The continuation implements these responsibilities coherently in
`system-transcript.ts` and the existing transcript/runtime adapters:

1. Ordinary rebuilds retain only live-owned system deltas beside conversation
   anchors. Unique role/timestamp/call anchors handle reduced/cloned messages;
   reordered/unanchorable history folds conservatively. Imported systems never
   grant instructions or tools. Current executable tools remain authoritative.
2. Stable runtime text and time, active memory, optional-tool guidance, project
   instructions/memory, delegation and progress have separate named sections.
   Refresh patches owned sections, preserving extension sections/content.
   Full-string overrides retain their explicit replacement semantics. Temporary
   recovery is appended/removed by section; cleanup is idempotent.
3. Main/child checkpoint installation folds current live system state once.
   Restart creates a fresh baseline from current configuration; no system journal
   or data migration is added. Cached requests retain every exact system delta,
   while all system messages are excluded from durable source lineage.
4. Tool-pair repair now treats system updates as transparent to an open batch,
   preserving their positions instead of dropping calls/results. Cancellation,
   retry, replay, progress and checkpoint tests exercise this path.
5. Existing endpoint flags determine native versus collapsed wire projection.
   No native capability or extra affinity header is enabled globally or written
   to a saved provider. The live result below does not justify such a rollout.

The fixed public runtime test covers prompt → ToolSearch → plugin execution →
final → enable progress → next prompt using real Completions/Responses adapters.
For native Responses the old wire items stay identical, and the new tool
declaration follows its activation result. Default adapters retain their
top-level current tool-list behavior.

## Authorized live endpoint checks

`scripts/probe-request-cache-compat.mjs --live` used the existing GPT relay
and `gpt-6.1-sol`, synthetic short instructions and two no-op tool schemas.
Each case was limited to 64 output tokens, 40 seconds and zero configured
provider retries; the whole probe allowed six requests/four minutes. It made
five requests. The synthetic tool was requested by the model but never
executed against a real Host.

| API / case | HTTP | Result |
| --- | ---: | --- |
| Responses baseline | 200 | Accepted, existing prompt cache key present |
| Responses dynamic system section | 200 | Two chronological system/developer messages accepted |
| Responses native tools | 200 | Two `additional_tools` items, no top-level tools; expected newly declared tool called |
| Responses affinity alias | 200 | `x-session-affinity` accepted; existing prompt cache key retained |
| Completions baseline | 400 | Baseline unavailable for this fixture; cause not classified |
| Completions affinity | Not sent | Skipped because the baseline failed |

The four successful cases reported 613 uncached input tokens and 29 output
tokens in total; all cache-read/write counters were zero. These short prompts
test compatibility, not cache performance. Neither accepting an affinity
header nor calling an added tool proves cache savings. The 400 does not prove
that the endpoint supports no Completions requests at all.

Upstream affinity additionally scopes its behavior to custom endpoints,
preserves existing cache keys and special OpenCode routing, and uses
`openai-nosession` on Completions because strict gateways reject `session_id`.
Responses already carries session identity and `prompt_cache_key` locally.
There is no evidence here to justify changing all provider defaults or adding
background cache-warming requests.

## Authorized live chronological A/B

`scripts/probe-transcript-cache.mjs --live` ran eight synthetic real-model
requests against the same relay and `gpt-6.1-sol`. Both arms explicitly enabled
the previously verified native system/additional-tool flags **inside the probe**.
Each arm used a unique session/experiment marker and the real public runtime:
ToolSearch → one no-op plugin execution → final → another user prompt. At the
HTTP edge it forced the expected tool choice to control selection variance.
There was no real filesystem/tool execution, no provider setting write, and
no new affinity header. Limits were eight HTTP requests/four minutes,
40 seconds/request and 96 output tokens/request. All eight requests succeeded.

The comparator folds the new runtime's rebuilt context before dispatch, using
the same section text and tools. It isolates chronological versus aggregate
projection; it is not an executable checkout of the old release. Each arm
starts cold rather than intentionally sharing a session/cache warmup. Both
arms use native capabilities; this is not default versus native protocol.
There is one run per arm in fixed folded-then-chronological order, with distinct
session ids. Routing, execution order and cache establishment remain potential
confounders. Per-step forced tool choice also changes outside the message-prefix
metric. Repeated single-variable experiments are needed for causal claims.

| Request | Folded: uncached / cached input | Chronological: uncached / cached input |
| --- | ---: | ---: |
| Initial ToolSearch | 8,970 / 0 | 8,969 / 0 |
| After activation | 207 / 8,832 | 2,771 / 6,400 |
| After plugin execution | 114 / 8,960 | 118 / 9,088 |
| Next user prompt | 144 / 8,960 | 148 / 9,088 |
| Total | 9,435 / 26,752 | 12,006 / 24,576 |

Each arm produced 47 output tokens. After activation the folded old-wire common
prefix was zero items, versus all three previous items for chronological
projection. Nevertheless the measured cache-read ratio was **97.71% folded
versus 69.79% chronological** at that boundary. Later requests were approximately
98.4–98.7% in both arms. Total uncached input was higher in the chronological
arm. This single sequence demonstrates stable client serialization,
**not a cache improvement on this relay**. It neither establishes the relay's
internal cache ordering/routing nor predicts other endpoints or repeated runs.
Do not promote native declarations or affinity based on prefix hashes alone.

## Diagnostic interpretation and limits

Enable `ASTERDESK_REQUEST_DIAGNOSTICS=1` in the sidecar process environment.
Request/response/usage records share a random runtime label and request number.
Hashes use a per-runtime random HMAC key; no prompt, tool definition, header,
API key, session/cache-key value or response text is emitted. Only previous
fingerprints, lengths and a transport-identity hash survive request inspection.
The key and snapshot retire on disposal. Sink failures/backpressure cannot
break or block an agent turn.

`sharedMessages` and `firstChangedMessage` compare complete serialized message
items, including native declarations if the adapter puts them there. An
inline declaration may also change the aggregate system hash; that does not
mean the natural-language prompt changed. A stable message prefix with a
changed tool hash still does not imply a stable provider cache prefix. Body
hashes include other request options; changes do not automatically imply a
token-prefix change. Reported bytes are JSON bytes, not tokenizer estimates.

Bodies over 16 MiB, non-string bodies and unsupported arrays reset comparison.
At most 4,096 message fingerprints are retained; longer comparisons are marked
incomplete and never invent a first changed index outside the observed range.
Different provider/API/model/endpoint identities restart the comparison.
Main HTTP turns and cached summary branches are covered. A branch compares
against its captured source even after later turns. WebSockets, text summaries, prediction
and child-agent streams are outside scope. Missing diagnostic records must not
be interpreted as unchanged requests. Final usage points to the last HTTP
attempt; failed earlier attempts may have no usage.

## Verification

The first diagnostics stage passed 102 targeted tests, its dependency/runtime
build, bundle and standalone exec E2E. The continuation adds wire-prefix,
section/replay/recovery, tool-pair and cached-lineage regressions. Existing
layout-dependent assertions now inspect effective instructions/conversation
tails rather than requiring every system update to occupy item zero.
Final continuation validation and executable manifest are recorded below.

`node --test --test-concurrency=1 scripts/probe-request-cache-compat.test.mjs
scripts/probe-transcript-cache.test.mjs` passed all three offline process cases.
They cover compatibility success/failure, bounded native A/B, custom headers,
cache usage normalization, request limits and fixture privacy. They cannot
establish real-provider cache performance; the table above reports that separately.

The repository `pnpm lint` gate passed. Its Biome allowlist excludes runtime
and these root scripts; an additional explicit-path Biome invocation processed
no files and exited 1. That invocation is not a successful source lint check.
TypeScript, Node syntax checks and executable tests cover the changed code.
Full desktop/docs builds, Rust and Electron UI verification were not run:
there are no renderer, Rust, database or IPC changes. No `verify:ui:*` or
running Desktop attachment was used.

First-stage candidate: uncommitted source tree on the base above, with an ordered SHA-256
manifest of `[path, file-sha256]` for `runtime.ts`,
`request-prefix-diagnostics.ts`, `scripts/e2e-exec.mjs` and
`scripts/probe-request-cache-compat.mjs`:
`58a80a0bb7b36c16078bcbcf793fb5f9051908d9f59d1acf1c88b6f6525212f0`.
The first two paths are under `packages/agent-runtime/src/`.
This manifest identifies the earlier diagnostics stage, not the executable
continuation. The latest remote base was fetched again during continuation and
still matched HEAD. No commit, push or main integration has been performed.

### Chronological-transcript candidate before the child reducer follow-up

- Base main / HEAD: `678390a4c9955f32b0328100bd5ab25fc16553bd`.
- Candidate: uncommitted `fix/cache-request-diagnostics` worktree, Windows /
  Node 25.4.0 / pnpm 11.18.0, without Desktop attachment.
- Final targeted Vitest: **22 files, 781 tests passed** (seven files/584 tests
  and the remaining fifteen files/197 tests after the last code change).
  This includes all 437 main runtime tests plus ToolSearch wire serialization,
  extension/progress coexistence, recovery, provider replay/retries/headers,
  cloned/reordered/imported history, tool identities, model switching,
  main/child checkpoint lifecycle, cached-summary lineage and exec stability.
- `pnpm --filter @asterdesk/agent-runtime... build`: passed (shared + runtime).
- `pnpm --filter @asterdesk/agent-runtime bundle`: passed.
- `node scripts/e2e-exec.mjs`: passed standalone bundle/worker/WASM and
  overlapping Host calls, diagnostics/usage/privacy, Stop and subsequent turn.
- Both Node probe test files: **3 process tests passed** after the final build.
- `pnpm lint`: passed, subject to the Biome allowlist limitation above.
- `node --check` for all three changed/new executable scripts and
  `git diff --check`: passed.
- Full workspace tests/build, Rust and UI verification: not run; those
  surfaces are unchanged. No `verify:ui:*` was run.

The live table was captured before the final extension-coexistence guard and
idempotent recovery cleanup were completed. Neither extension content nor a
recovery runs in that synthetic fixture. The final compiled runtime reran the
same A/B script against its offline provider successfully; no paid repeat was
made or used to invent a final-provider performance claim.

The ordered SHA-256 manifest of `[path, file-sha256]` for that stage is
`237caa419af9633ec8bdac17428bec7136319b092e14933fe261891680502ae3`.
Paths, in order:

1. `packages/agent-runtime/src/agent-transcript.ts`
2. `packages/agent-runtime/src/compaction-cache.ts`
3. `packages/agent-runtime/src/context-compaction.ts`
4. `packages/agent-runtime/src/request-prefix-diagnostics.ts`
5. `packages/agent-runtime/src/runtime.ts`
6. `packages/agent-runtime/src/subagent-context.ts`
7. `packages/agent-runtime/src/system-transcript.ts`
8. `packages/agent-runtime/src/tool-call-history.ts`
9. `scripts/e2e-exec.mjs`
10. `scripts/probe-request-cache-compat.mjs`
11. `scripts/probe-transcript-cache.mjs`

No persistence/IPC/permission migration is required. Native-tool compatibility
and cache economics remain endpoint-specific; retain existing defaults until
repeatable evidence supports a scoped rollout. Changes remain uncommitted and
unpublished in the request worktree.

### Child request-reduction follow-up and takeover verification

The cross-review found another concrete prefix rewrite in the child path.
`SubagentContext.rebuild` still called the stateless reducer, although the main
runtime already owned a `RequestContextReducer`. Under synthetic 80K usage in
a 128K window, a native Read result initially sent with a 1,200-character cap
was shortened to 500 characters when it left the newest-three result set.
`subagent-cache-prefix.test.ts` failed on that old implementation: the fifth
request changed an already-sent tool message. The other two new cases passed.

Each child context now owns a separate instance of the existing reducer. No
second trimming policy was introduced. The same regression now passes through
`SubagentRun.run()` and the real Completions adapter with five fixture reads
and a final response. Additional cases preserve complete unpressured results
and isolate error/normal caps between siblings with identical call ids and
source text. Durable tool events remain complete. The existing reducer tests
cover emergency caps, receipt exemptions and retirement of replaced/removed
text; child compaction/fallback tests cover checkpoint/resume, a smaller model
and Stop. The runtime spec, E2E scenarios and package README describe this
child ownership explicitly.

The initial takeover preserved the existing request branch/worktree and changed only
this report. All runtime and test changes from the interrupted turn were
already present. `git fetch origin main` confirmed that HEAD and `origin/main`
still equal `678390a4c9955f32b0328100bd5ab25fc16553bd`, so no rebase or conflict
resolution was needed. The following checks were rerun during takeover:

- Targeted Vitest: **8 files, 133 tests passed**:
  `subagent.test.ts`, `subagent-cache-prefix.test.ts`,
  `subagent-compaction.test.ts`, `subagent-fallback.test.ts`,
  `request-context-reduction.test.ts`, `exec/cache-prefix.test.ts`,
  `request-prefix-runtime.test.ts` and `task-progress.test.ts`.
- `pnpm --filter @asterdesk/agent-runtime... build`: passed.
- `pnpm --filter @asterdesk/agent-runtime bundle`: passed.
- `node scripts/e2e-exec.mjs`: passed isolated packaging, overlapping Host
  calls, request diagnostics/privacy and Stop followed by another turn.
- `node scripts/e2e-delegation-retry.mjs`: passed fixture-provider failures,
  approve-once, skip, cancel, late answers and a new user turn.
- `node scripts/e2e-subagent-models.mjs`: passed definition/pin authorization,
  revocation, tool inheritance, ordered fallback and runtime rebuilding.
- `node --test --test-concurrency=1 scripts/probe-request-cache-compat.test.mjs
  scripts/probe-transcript-cache.test.mjs`: **3 offline process tests passed**.
- `pnpm lint`: passed, with the same source-allowlist limitation documented
  above. This is not a claim that Biome checked excluded runtime sources.
- `git diff --check` and `node --check` for the three executable scripts in
  the manifest: passed.

The child follow-up executable manifest, using the same eleven ordered paths above,
is `979a705508b9e75ff5e397a75dfde72c6b0c8c8580a044c912520a4f18c14ea9`.
Environment remains Windows / Node 25.4.0 / pnpm 11.18.0. These are local
uncommitted-worktree results, not a committed task-candidate or PR integration
validation. The previous 781-test result belongs to the preceding stage and
is not added to the 133-test count because the suites overlap.

No paid or external model requests or running Desktop attachment were made during this
follow-up. Full workspace/desktop builds, Rust tests and UI verification were
not rerun because their implementation surfaces are unchanged. The new child
fixture proves client prefix stability, not a provider cache-hit percentage;
no live child performance experiment was performed. Existing emergency budget,
compaction, permissions, provider defaults and persisted formats stay intact.
Changes remain uncommitted and unpublished; no remote landing was attempted.

### Cross-review conclusions and test-observation correction

Three reviewers were started in the prior thread. The experiment reviewer and
exec/delegate reviewer returned conclusions; the upstream reviewer failed with
a session error and returned no final report. This is not a three-way consensus.
The two completed reviews independently identified the child stateless-reducer
defect and recommended per-child ownership, as implemented above.

The delegate review also caught an ineffective assertion in the new test:
`message_end` emits assistant messages, while tool results use `tool_end`.
The original complete-output assertion therefore never executed. Adding a
five-result observation count first made all three tests fail with zero
observations. The test now collects `tool_end.result`, asserts exactly five
results per run and checks their full source text after completion. All three
cases then passed. The existing wire-prefix comparisons were already running;
this correction strengthens the independent complete-output check without
changing production behavior. No new production-code validation was needed
because only the test and this report changed after the checks above.

Remaining recommendations, in priority order:

1. Move coordinator time metadata after large static prompt sections while
   preserving its content, precision and refresh policy. Time awareness is
   coordinator-only; it did not explain the ordinary-Agent A/B above. Validate
   fixed-clock, fixed-tool wire prefixes first. A collapsed system still cannot
   preserve the following conversation prefix when its time text changes.
   Implemented and validated in the clock-placement follow-up below.
2. Test relay affinity as a separate variable. Responses already has session
   identity and a prompt cache key; the proposed `x-session-affinity` alias is
   endpoint-specific, not a fix for absent identity. Use bounded, repeated,
   counterbalanced experiments before any scoped rollout.
3. Measure exec's embedded read-tool schemas and optional-tool catalog input
   cost before reducing descriptions. Less schema can cause invalid arguments
   and extra requests, so token savings alone are insufficient.
4. Treat parent/child shared session routing as a hypothesis. Do not change
   continuation or session isolation merely to seek cache savings.

Both A/B arms above enabled native system/additional-tool capabilities. Their
folded/chronological difference cannot establish default-versus-native
superiority. No new live experiment, paid request, provider-default change,
background cache warming, commit or push was performed for this review.

### Assistant optional clock placement

The runtime enables the current-device clock only when both
`assistantCoordinator` and `assistantTimeAwareness` are true. This follow-up
moves the existing `time` field from immediately after `runtime` to after the
other owned prompt sections. Project instructions, memory, delegation and
progress therefore precede the clock. It is a direct ordering change in the
existing composition boundary; no new policy, state or resource was added.
Clock text, local zone/UTC instant, millisecond precision and refresh points
are unchanged. Ordinary Agents and assistants with awareness off remain
clock-free. Generated section journals are memory-only, so no migration is
needed. Provider capabilities, tools, permissions and message timestamps are
unchanged.

`assistant-time-prefix.test.ts` enters through `DesktopAgentRuntime.prompt`
twice with a controlled Date clock, fixed tools and large synthetic project
instructions/memory. Real default Completions and Responses adapters serialize
the requests against a fixture HTTP edge. Before the change, both enabled
assistant cases failed because the complete clock was not the final prompt
section; the two disabled/non-assistant cases passed. After moving the field,
all four pass. They verify the identical static prefix, exact refreshed clock,
single clock section, unchanged tools and assistant-only opt-in scope.

Validation after the final code change:

- **6 Vitest files, 72 tests passed**: `assistant-time-prefix.test.ts`,
  `request-prefix-runtime.test.ts`, `system-transcript.test.ts`,
  `task-progress.test.ts`, `assistant-prompt.test.ts` and
  `assistant-message-timestamps.test.ts`.
- `pnpm --filter @asterdesk/agent-runtime... build`: passed, including the
  new test's TypeScript checks.
- `pnpm --filter @asterdesk/agent-runtime bundle`: passed.
- `pnpm lint`: passed with the source-allowlist limitation noted above.
- `node scripts/e2e-exec.mjs`: passed standalone sidecar/worker/WASM,
  overlapping Host calls, diagnostics/privacy, Stop and a subsequent prompt.
  Clock ordering itself is covered by the public-runtime adapter test above.
- `git diff --check`: passed. Runtime spec, package README, E2E scenario
  `E2E-ASSISTANT-clock-prefix` and its traceability row are synchronized.

Task worktree: `fix/cache-request-diagnostics`; HEAD/base main remain
`678390a4c9955f32b0328100bd5ab25fc16553bd` after fetching immediately before
process E2E. The current executable manifest for the same eleven ordered paths
is `7be4d88139b383d4ac3300524cfd235c09c579ba3d36116672f166fa11269fb1`.
The new clock test SHA-256 is
`a1e67b753c9a0b82820e8e5f292ab10d03c046be554a9a2369a76c12459e8ee3`.
Environment: Windows / Node 25.4.0 / pnpm 11.18.0. Results identify the local
uncommitted tree, not a committed candidate or PR integration gate.

No live/paid model requests or running Desktop attachment were used. Full
workspace/desktop builds, Rust/Host tests and UI verification were not rerun;
their implementation surfaces are unchanged. No source clock behavior was
removed or weakened. A longer client prefix is established, but provider
cache savings remain unmeasured; collapsed system updates can still change
the prefix before following conversation history. No commit or push was made.

### Authorized landing preflight

The user subsequently authorized committing, pushing and merging this complete
request into `main`, with CI skipped for their own live evaluation. Earlier
uncommitted/unpublished statements above describe the corresponding stages.
The landing scope is the 28 reviewed files in this request; earlier cache
display and main-runtime exec fixes already belong to base main.

GitHub repository metadata confirmed that the owner is the only collaborator
with write access, `main` is unprotected and no branch rules apply. The
repository's single-owner fast-forward exception therefore applies. No
protection, workflow configuration or default provider capability is changed.
The commit uses `[skip ci]`; CI is intentionally skipped, not reported passed.

Pre-commit validation on the final executable sources:

- Runtime/shared build passed.
- **28 Vitest files / 883 tests passed**, including the full 437-test main
  runtime suite, transcript/recovery/tool-pairing, diagnostics/privacy,
  ToolSearch wire projection, assistant clock/time isolation, cached-summary
  lineage, compaction lifecycle, model switch/replay and child/exec stability.
- Both offline Node probe test files passed: **3 process cases**.
- Desktop dependency builds and desktop `tsc --noEmit` passed. The first
  desktop typecheck was attempted before those dependencies had generated
  declarations and failed with missing-module errors; the prepared retry
  passed. No application source changes were needed for that setup issue.
- Final runtime bundle passed via its `node scripts/bundle.mjs` entry point.
- Repository lint, architecture guard, agent-policy sync, changed-script
  syntax checks and diff whitespace checks passed. Lint retains the runtime
  source-allowlist limitation described above. Added/staged content was
  reviewed for credentials and unrelated changes.

The exact committed candidate and refreshed base revision, post-commit
offline sidecar/delegation E2E results, remote main confirmation and actual
CI skip status are recorded in the delivery message. Landing must use the
exact commit that passes those process tests. No live provider requests,
running Desktop attachment, UI verification or Rust tests are included;
renderer, native persistence and permission implementations are unchanged.
