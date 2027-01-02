# Agent runtime

Node sidecar and agent execution. Host operations remain owned by Rust
host-core and cross the existing `host.proxy` / `tools.execute` boundary.

## Pi 1.10 kernel

The agent loop starts with authoritative system instructions and tool
declarations, then appends named instruction/tool deltas chronologically.
Runtime history and cached durable lineage exclude every generated system
message; the exact provider request retains them. The public pi-coding-agent
API converts ordinary messages and estimates their retained-window cost.
Desktop code supplies the active-turn reminder, system/tool estimate,
checkpoint projection, tool pairing, selection policy and summary templates.
Use the agent-transcript helpers when changing tools or restoring history.
Pi keeps executable tools separate from model-facing system declarations.

Desktop policies decide when to retry silent responses, progress reports
and incomplete Goals. Use `beginRecovery` and its cleanup in `finally` to
scope each instruction without flattening Pi's named prompt sections.

Main and child agents use `restoreAgentContext` for rebuilt turns. Pass
the owning agent's tools so each turn receives a separate array without
changing tool implementations or permission checks.

Use `lastConversationIndex` to locate the response before trailing Pi
system updates. Replay instructions from live state when replacing history.

Use `providerRetryHistory` for main and child provider retries and child
fallback. It preserves Pi system updates after a failed assistant response
without rewinding across newer conversation messages.

History replacement and retries retain live updates beside their conversation
anchors, including reduced message clones. Imported systems grant neither
instructions nor tools. Checkpoints fold current state into a new baseline;
restart constructs a fresh baseline from current configuration, with no durable
system journal. Unanchorable/reordered replacements fold conservatively.
Each context-budget warning is appended once to this live journal and retained
through later requests. Checkpoints retire the warning with the old window.
Warnings are never persisted or displayed as conversation messages.
Only explicit full prompt overrides replace all sections. Ordinary runtime
refreshes patch owned time, memory, project, delegation and progress sections,
preserving extension sections. Ordinary Responses bindings default to standard
chronological system/developer messages so discovering directory instructions
does not rewrite the first request item. Explicit model opt-outs still fold
the effective state. Native tool updates remain a separate opt-in capability;
ordinary Responses keeps its current top-level tool declarations.

`scripts/replay-session-cache.mjs` (at the repository root) can replay an
explicitly supplied canonical transcript turn against a built runtime. It
restores the latest preceding checkpoint, stubs every Host operation and model
response, and reports only request-prefix metadata. It never executes saved
commands or measures live provider cache counters. Synthetic parser/comparison
coverage is in `scripts/replay-session-cache.test.mjs`; the standalone sidecar
HTTP regression is `scripts/e2e-instruction-prefix.mjs`.
Optional request-prefix diagnostics report fixed message/section categories,
changed fields, movement of the first differing item, and changes to all
top-level request properties and final HTTP headers via keyed fingerprints.
Separate bounded records distinguish system appends from historical edits;
external names, credentials, cache keys and message contents are never logged.

Only opted-in assistant coordinators receive the current device clock. Its
owned prompt section follows the other runtime sections so refreshing time
preserves the preceding instruction/memory prefix. Clock content, precision
and refresh timing are unchanged. `assistant-time-prefix.test.ts` covers two
user prompts through the real default Completions/Responses adapters with a
controlled clock, plus disabled awareness and ordinary-Agent isolation.

Pi owns steering dispatch. The desktop tracks message identity for receipts,
wait interruption and history retention. Only continue a settled run when
Pi's queue preview contains an outstanding desktop steering message.

Text summaries and their budgets omit assistant thinking as in Pi 1.10.
Signed provider prefixes and compatible DeepSeek replay remain independent.
See the [Pi behavior audit](pi-behavior-audit.md).

The local message, compaction and template modules adapt PI-Desktop
agent-runtime at c727cbef3e075de65ab85aabdc3d0e6610fe43d4. The AsterDesk
patches preserve search events, tool activation, provider replay, token
retries, service tier forwarding and the GPT-6.1 Sol fallback window.
Run the [frozen fixture suite](test/fixtures/pi-0.85.1/README.md) on each
kernel update. Do not regenerate old fixtures with the candidate SDK.

## Unified workflow

All Agent sessions and ordinary delegates use Read and line-anchored Edit.
There is no Safe/Fast behavior setting. Legacy behaviorMode fields remain
readable for saved-data compatibility and do not affect execution.
PatchEdit and ReadContext are not registered. Historical tool rows remain
readable. OpenAI /fast remains a separate per-session service-tier preference.

Exploration is bounded by relevant evidence. Verification expands with the
affected dependencies, risk and failures. Read back changed code when needed.
Parents report meaningful milestones without counting tool calls, and the
final response reports actual verification and remaining blockers.

## Read-only exec

`exec` accepts `{ code: string }`, an async JavaScript function body in a
fresh QuickJS/WASM worker. For example:

```js
const results = await Promise.all([
  tools.Grep({ pattern: "TODO", path: "apps/desktop/src", headLimit: 10 }),
  tools.Grep({ pattern: "TODO", path: "packages/agent-runtime/src", headLimit: 10 }),
]);
text(results);
```

Every root Agent read/search uses exec, including a single operation. Direct
Read, Glob and Grep schemas are hidden and ToolSearch cannot
activate them. Only currently eligible native reads are callable inside exec.
`ALL_TOOLS` lists them; `await describeTool("Grep")` returns its schema.
Tool promises resolve to native text and reject with an Error. When using
`Promise.allSettled`, inspect `reason.message` for rejected results.
Nested reads retain native argument preparation/validation, extension hooks,
instruction preflight, permissions, path containment, and native output budgets.

The root Agent exposes exec with one execution workflow. Plan/Goal negotiation,
the personal-assistant coordinator and private expert roles do not gain it.
Ordinary Agent delegates with native reads also receive exec. It batches
only their resolved Read, Glob and Grep grants, retaining
direct tools and per-read Host checks without a root approval lease. There are
no Node, network, import, or timer APIs in the VM. Writes, commands, plugin
tools and recursive exec remain outside this surface.

Each script permits 32 native reads with at most eight in flight, 64 KiB
of UTF-8 arguments per read, 32,768 source characters, a 64 MiB VM heap, and
a 60-second default / 120-second maximum deadline. Two workers may run per
runtime process. Output defaults to 32,768 characters, capped at 65,536;
the optional first-line `// @options: {"timeout_ms":60000,"max_output_tokens":8192}`
uses four characters per requested output token as a character budget.
Call summaries are appended separately. The worker bridge additionally rejects
more than 256 output items, 65,536 output characters, oversized return/store
payloads or arguments, and more than 128 helper/tool bridge calls.

Stopping, deadline expiry, and script completion cancel pending nested work.
The invocation waits for native cleanup and actual worker exit. `details.calls`
records bounded arguments, start/end timestamps, elapsed milliseconds and
success/error/cancellation for each admitted read. Elapsed time includes
queueing, hooks and permission waits. Caught failures remain visible there
and in the textual call summary. These use existing tool-result fields;
no storage migration is introduced. Additive `tools.exec.begin/end` Host RPCs
issue and revoke opaque invocation capabilities for nested `tools.execute`.

Project/scratch reads remain automatic. In Ask/Accept edits, the first external
read asks once for the script's external reads; concurrent calls share approval
or denial. Completion/Stop/timeout revoke the grant. The next script asks again,
even if an older client sent Allow session. Full access skips approval for this
and later scripts. The approval card explains this scope. Path and ignore checks
still apply. The transcript expands to show source, output and per-read metadata.

## BrowserREPL

`BrowserREPL` is an on-demand `ToolSearch` capability for the root
`DesktopAgentRuntime` in Agent mode only, with `plugin_pi_browser_Browser`
enabled. Delegates (even `tools: inherit`), the assistant coordinator, Plan and
Goal never receive it. It does not change read-only `exec`.

Call `BrowserREPL({ code: "..." })` (optional `action: "run"`, `timeoutMs` and
`title`). Each conversation runtime retains its own QuickJS/WASM worker and
frozen `tab` proxy, bindings, functions and closures between calls. Scripts
support top-level await and last-expression results, not top-level return.
For example, run these as two separate calls:

```js
let page = await tab.snapshot();
function inspect() { return tab.snapshot(); }
text(page);
```

```js
page = await inspect();
console.log(page);
page;
```

For an already-open built-in page, list before selecting; no toolbar handoff
button is required:

```js
text(await tab.tabs()); // Browser: { action: "tabs" }
// Match the intended available tab by title and URL; ask the user if ambiguous.
await tab.select("exact-tab-id-from-tabs"); // Browser: { action: "selectTab", tabId }
text(await tab.snapshot());
```

`tabs()` returns the structured Browser result `{ ok, action, tabs }`. Each tab
has `{ tabId, title, url, active, selected, available }`; `active` describes
visible chrome, while `selected` is this conversation's automation target.
`select(tabId)` returns `{ ok, action, state, page }` and binds an available
existing page only for the current tool invocation's conversation. IDs are
opaque strings, passed exactly as returned, never trimmed or coerced. Other
session/turn/target selectors remain forbidden. Once selected, keep that target;
if unavailable, report it rather than silently choosing another page. Do not
automatically navigate or reload an already-open page to bind it, or fall back
to external browsers, Playwright/Edge or desktop automation. `navigate` remains
available for tasks that explicitly need to open a URL; existing helpers remain
compatible.

Prefer snapshot UIDs. For canvas or other coordinate input, use the frozen
`tab.mouse` helper in viewport CSS pixels (not screenshot device pixels):

```js
await tab.mouse.move(180, 150);
await tab.mouse.click(200, 150);
await tab.mouse.drag(100, 260, 420, 260); // optional fifth argument: 1-32 steps, default 8
await tab.mouse.scroll(300, 320, 240); // deltaY, optional deltaX; positive Y scrolls down
```

Each gesture uses one Browser action and the current page's input capability.
Check `await tab.capabilities()`: `pointer` means native input; `syntheticPointer`
allows target-local DOM gestures without taking keyboard focus. Inspect the
returned `mode` and `trusted`. Synthetic events cannot guarantee CSS hover,
native dragging or activation on sites that require trusted input.
There is no persistent button state or system pointer control. Recheck the page
before continuing after an interruption; dispatched events cannot be undone.

Prefer a current element UID over coordinate input when both are available.
Keep ordinary browsing in Browser or BrowserREPL. Reserve Playwright for
automated tests and network interception. A missing capability does not
authorize a change of browser. See the [keyboard and download examples](../../apps/desktop/resources/plugins/pi.browser/README.md).

Use existing Browser argument objects with `tab.navigate`, `snapshot`, `click`,
`fill`, `evaluate`, `console`, `capabilities`, `wait`, `hover`, `press`, `download`, `viewport`
and `cdp`. Results are structured Browser results, not Playwright objects.
Await every action; even concurrently created calls execute sequentially through
Browser preparation/validation, extension hooks, Host permissions and the current
session/turn/cancellation context. Scripts may select only session-local tabs
through `select`; session/turn and raw target overrides remain forbidden.
Retained state never retains approval. No Node, filesystem, imports,
direct networking, timers or other tools are available in the VM.

`BrowserREPL({ action: "reset" })` clears JavaScript only, never browser tabs.
Ordinary script errors preserve state; duplicate top-level `let`/`const` needs
reassignment or reset. Stop, mode exit, runtime disposal/replacement, timeout,
unawaited work or resource failures discard state. Ten idle minutes expire it;
while retained, the worker prevents runtime hibernation. Already dispatched
actions are not rolled back or automatically retried: inspect before continuing.

Limits: 64 MiB heap, 32,768 source characters, 60-second default / 120-second
maximum deadline, 32 browser actions, eight pending (serialized), 65,536 text
characters / 256 output items, 131,072 serialized characters per action result
or script return, and four retained workers per process. Full permission and
lifecycle contract: [tools spec](../../docs/spec/03-runtime/03-tools-and-permissions.md#23-persistent-browser-only-javascript-browserrepl).
Offline worker/runtime acceptance and command placeholders are recorded in
[E2E-BROWSER-REPL](../../docs/spec/06-delivery/04-e2e-test-plan.md#e2e-browser-repl-persistent-browser-orchestration).

## Assistant provider replay

Finished assistant rows may carry versioned `providerReplay` metadata with the
source provider/API/model and original text, thinking, hosted-search and tool-call
block order. Real text/thinking/tool signatures, redacted reasoning and Responses
namespaces are retained; ordinary unsigned text rows do not gain metadata.
Capture is bounded to 8 MiB of JSON per row (the canonical replay limit), 32
nesting levels and 16,384 nodes. Streaming scratch fields are discarded before
traversal and sizing, never converted into visible content or read through getters.
Responses and Codex Responses thinking signatures must contain a JSON reasoning
object; their original strings, including encrypted content, are retained. Text
signatures keep the adapter's versioned/legacy ID format; other APIs remain opaque.

Main-session restoration and explicit Task resume join tool rows before applying
replay. The source identity, exact display text/thinking and complete unique set
of tool IDs/names/arguments must still match. Malformed or stale metadata falls
back atomically to the existing transcript conversion, without injecting calls or
copying signatures between models. Legacy hosted-search fallback checks every
recorded provider/model identity and any API declared in provider replay; genuinely
unknown legacy identities remain compatible. The legacy DeepSeek fallback remains
available; compaction strategy is unchanged.

Offline regression coverage: `src/assistant-provider-replay.test.ts` validates the
bounded codec and `src/provider-replay-runtime.test.ts` exercises save/reload,
provider/model fallback, child tool alignment and a real explicit Task resume.

`assistantParts` is separate display-only metadata: UTF-16 ranges into the unchanged
text/thinking fields and normalized search-round IDs in provider block order.
The main Runtime emits this table with coherent text/search snapshots, including
delta transport and final/aborted rows. It never supplies replay or model context.
`src/assistant-display-runtime.test.ts` covers the public prompt/stream/wire path.

## Validation

Set `ASTERDESK_REQUEST_DIAGNOSTICS=1` in the sidecar environment to inspect
main-runtime HTTP prefix changes. It is off by default. The final serialized
adapter body is observed after payload hooks; transport attempts have separate
request numbers, and final usage points to the last attempt. Stderr contains
runtime-local keyed hashes, byte/message counts, common-prefix comparisons,
reduction counters, mode/activation count and checkpoint generation only.
No body, headers, credentials, cache key or session identifier is logged.
Keys are ephemeral and comparisons do not cross runtime/provider identities.
The previous request retains at most 4,096 message fingerprints. Bodies over
16 MiB, non-string bodies and unsupported shapes reset the comparison. This
also compares cached summary HTTP calls against their own frozen source without
advancing the ordinary request baseline. A `compaction-prefix` record links to
the source request and the summary usage by runtime and request number.
The changed groups distinguish `parallelTools`, `outputLimit` and `sdkTimeout`
from tool definitions, response formats and other HTTP headers. It
does not capture WebSocket traffic, text-only summaries, predictions or child
agent requests. Missing records are not evidence of a stable prefix.

`node scripts/probe-request-cache-compat.mjs --live` accepts the same resolved
provider/proxy stdin format as the exec probe. It permits at most six actual
requests in four minutes, with 64 output tokens and a 40-second per-case
deadline. It checks Responses system updates, native tool additions and routing
headers, then the same endpoint's Completions baseline/affinity when available.
It never executes a requested fixture tool or writes a live profile. Acceptance
of a field is not proof of cache savings. See the
[comparison and measured limitations](../../docs/implementation/request-cache-diagnostics.md).

`node scripts/probe-transcript-cache.mjs --live` uses the same stdin format
for a Responses endpoint already verified to support chronological systems
and native tool declarations. It compares the real runtime against a probe-only
folded rebuild, forces ToolSearch → synthetic plugin → final → next prompt,
and caps the whole experiment at eight requests/four minutes, 96 output tokens
and 40 seconds per request. Only synthetic Host execution and metadata/usage
are used. It does not enable capabilities in the user's saved configuration.

`src/exec/cache-prefix.test.ts` and `src/subagent-cache-prefix.test.ts`
exercise five reads through real runtime/provider adapters at an offline edge.
Ordinary and error results remain complete and previously sent items stay
identical. `context-compaction-lifecycle.test.ts` covers main/child waits at the
safe boundary, main prompt preflight, frozen-anchor installation and intact
unsummarized thinking/tool tails after installation. Ordinary requests have no
independent trimmer or cross-checkpoint projection caps. Formal checkpoint and
overflow recovery remain bounded. `request-context-reduction.test.ts` covers
the monotonic durable usage ledger. These tests do not claim live cache hits.

`node scripts/probe-exec-cache.mjs --live [--pressure]`
(from the repository root) is an explicitly authorized live diagnostic. Supply
`{ provider, networkProxy?, systemProxyUrl? }` as JSON on stdin, with an
in-memory resolved `RuntimeProviderConfig`; never pass credentials on the
command line or persist them. A system proxy URL must already be resolved for
the provider endpoint. The probe runs three synthetic read turns, caps each
response at 384 tokens and the total at twelve requests/three minutes, and
records only hashes, lengths and usage. `--pressure` seeds a synthetic 80K
usage ledger to exercise context pressure without sending 80K tokens.
The obsolete `--legacy-reduction` comparator is rejected.
Do not use historical user transcripts or run this from ordinary tests/CI.

File-backed `ViewImage` uses Host `tools.execute` for permissions and bounded
reads. Full access reads external images directly; Ask/Accept edits use the
normal permission card. The runtime validates Host image replies before adding
pixels to model context and never falls back to direct filesystem reads.
Session-owned `context-image:` recovery remains local. Offline coverage:
`view-image-host.test.ts`, `runtime.test.ts` and
`node scripts/e2e-view-image.mjs` (build the runtime and host-core first).

Native Pi history reads support numeric v1/v2, unversioned sessions and the
pre-tree `"1.0.0"` header alias through an isolated in-memory SDK projection.
Legacy history remains read-only: browsing never upgrades the source or enables
prompt/fork. Display IDs remain stable across search, detail and refresh.
`native-pi-legacy.test.ts` exercises that user path with temporary files;
`native-pi-projection.test.ts` covers compaction references and v2 branch identity.

```sh
pnpm --filter @asterdesk/agent-runtime... build
pnpm --filter @asterdesk/agent-runtime test
pnpm --filter @asterdesk/agent-runtime bundle
node scripts/e2e-exec.mjs
```

Run the last command from the repository root. It copies the sidecar, worker
and WASM outside the repository and uses an offline provider and Host proxy
fixture. It proves packaging and overlapping proxy calls, not Rust permission
implementation, real model tool selection, or the packaged Electron UI.

## OpenAI Fast mode

Main resolves session intent and model permission before passing `fastMode`.
Only supported main-session streams request the priority tier. Reused runtimes
update it with `setFastMode`; extension model changes clear it. Compaction,
delegates and one-shot requests keep their default tier.

## Native Pi rollback preflight

Stop writers and use an isolated copy of the native Pi sessions directory.
From the repository root, run the read-only check against that copy.

    node packages/agent-runtime/scripts/check-native-rollback.mjs <snapshot-directory>

Exit 2 blocks rollback because Pi 0.85.1 ignores context edits and may send
omitted or superseded content to the provider. Exit 1 blocks rollback when
the snapshot cannot be checked. Exit 0 only rules out recorded context edits.
It does not establish compatibility of the rest of the profile. This check
is manual and does not intercept launches of older binaries.

Keep affected files with the newer reader. For a rollback use a separate
pre-upgrade snapshot, retain the current profile and reconcile later turns
before switching. Never remove edit rows to make the check pass.

To reproduce the compatibility boundary without using any profile, supply
the installed baseline checkout's agent-runtime package directory.

    node packages/agent-runtime/scripts/verify-native-downgrade.mjs <old-checkout>/packages/agent-runtime

### Export one edited branch for rollback

With writers stopped, use a trusted 0.85.1 installation and an offline
snapshot. Choose a fresh output path outside both live session directories.

    node packages/agent-runtime/scripts/export-native-rollback.mjs <old-checkout>/packages/agent-runtime <snapshot.jsonl> <new.jsonl>

This writes only the active branch and materializes its latest context edits.
Inert entries preserve branch and checkpoint references. The exporter checks
non-system replay against the earlier SDK before writing. It rejects existing
destinations. Discard partial output on failure. Preserve the complete source
for other branches. This is a compatibility copy, not a redaction utility.
Test it in a separate old profile before switching and never load both copies
in one profile because they share a session ID.

## Isolated plugin `agent.run`

`src/plugin-run-sidecar.ts` is a separate one-run process entry, emitted by
`tsc` as `dist/plugin-run-sidecar.js` (also exported as the
`@asterdesk/agent-runtime/plugin-run-sidecar` subpath). It is not the managed
sidecar, the main-agent loop, or `completeOneShot`. Launch it once per run;
the final result is flushed before natural process exit.
`scripts/bundle.mjs` also emits `dist-bundle/plugin-run-sidecar.js` alongside
the existing entries and resources. Main resolves the packaged entry at
`resourcesPath/agent-runtime/plugin-run-sidecar.js`; worker/WASM names and
relative locations remain unchanged.
The one-run entry builds separately with esbuild `ignoreAnnotations: true`:
pi-ai's side-effect annotations otherwise omit `ModelsImpl` initialization
behind barrel exports. Existing managed-sidecar/worker build settings stay
unchanged.

The run uses only the supplied ordered user/assistant messages, optional
system text and generic native file-tool guidance. It inherits no chat,
project instructions, extension, memory, skill, persistence, MCP, shell,
plugin tool or delegation state. Native provider bindings and shared retry
primitives execute real pi-ai streams over SSE; provider-hosted web search is
disabled. Tools default to none. Only explicit `Read`, `Glob`, `Grep`, `Write`
and line-number/tag `Edit` schemas are admitted. Writes additionally require
`permissionMode: "acceptEdits"` and a scope that is not read-only.

### One-run NDJSON protocol

Stdin and stdout carry one JSON object per line. Stdout contains only these
protocol frames; there are no prompt, credential or provider-error logs.
Types live in `src/plugin-run-protocol.ts`; serializable input/events/results
derive from the SDK contract (callbacks remain in Main).

```ts
// Parent -> child, exactly once. Never serialize a resolveAuth function.
{ type: "start", runId, input, provider, thinkingLevel,
  tools: [{ name, description, parameters }] }
// Parent -> child, for this process's run only. Status stays in Main.
{ type: "control", action: "stop" | "pause" | "resume" }
{ type: "control", action: "send", messages: [{ id, role: "user", content }] }
{ type: "toolResult", id, result: { ok, content, isError?, errorCode?, denied? } }
{ type: "authResult", id, auth } // Full native ModelAuth, not just an API key.

// Child -> parent
{ type: "event", event: { runId, type: "text" | "turn" | "tool" | "state", ... } }
{ type: "tool", id, name, args }
{ type: "auth", id }
{ type: "result", result }
```

Tool/auth transport IDs are fresh UUIDs, distinct from model tool-call IDs.
Only the current correlated reply is accepted. A tool reply becomes a paired
native tool-result message; recoverable errors retain `isError`, while an
explicit denial ends the run. For OAuth launch providers, native auth
resolution requests `{type:"auth",id}` on each request. Main must answer
using only that launch provider's credentials, including native auth headers
and per-credential base URL. The child cannot select a different provider.
No general Host proxy is exposed.

Pause is cooperative before models, retries and tools, not an interruption of
in-flight work. Resume and stop wake paused boundaries. Stop, stdin EOF,
process shutdown and timeout abort outstanding model/tool/auth waits; late
non-state events are suppressed. State events use `running`, `paused`, then
the terminal stop reason. Main maps these to its public status lifecycle.

Send admission is atomic. The helper returns accepted/rejected IDs; IPC has
no separate admission receipt frame. Main must validate and bound admission
before acknowledging its generated IDs. Conservatively limiting all sends
in a run to 32 messages / 64 KiB avoids queue-drain races without additional
acknowledgments. Rejected IPC admission fails the run. Terminal results list
accepted-but-not-consumed IDs and their count; consumption means the native
model stream has started, not that the provider completed successfully.

### Bounds and ownership

- Frames: 2 MiB; assembled model context: 4 MiB; accumulated result text and
  each tool result: 256 KiB; tool arguments: 64 KiB. Streaming generated
  text/thinking/tool-call deltas are additionally capped at 2 MiB per turn.
- Turns: default 8, maximum 32; total tool calls: 128. Queue: 32 messages /
  64 KiB, with at most 256 distinct accepted IDs over a run. Run/message IDs
  contain 1–128 ASCII word or hyphen characters.
- Timeout: default 120,000 ms, accepted range 1–300,000 ms. Main owns the
  queue-inclusive deadline; pass the remaining allowance and enforce its
  own watchdog and process teardown as well.
- Optional `maxTokens`: any positive safe integer (up to
  `Number.MAX_SAFE_INTEGER`), counting cumulative input + output + cache-read +
  cache-write tokens. Every request's output cap is at most the remaining
  allowance. Input tokens are not estimated, so the first request can exceed
  the allowance; no subsequent tool or model runs after exhaustion.
- Aggregate usage preserves explicit zero. Missing wire usage or unaccounted
  failed attempts set `incomplete`; with a token budget, continuation fails
  closed as `max_tokens`. Budgeted requests do not retry unknown-usage failed
  attempts. Shared retries retain explicit output limits instead of applying
  the opaque-400 output-limit removal repair.

Main remains responsible for provider/model resolution, event callbacks,
status and send receipts, queue-inclusive timing, pool limits, permission
leases, native tool dispatch/cancellation, path containment, and locating and
shipping this compiled entry plus dependencies. The child validates tool
grants but does not replace Rust/Main filesystem authorization. Setup and
terminal errors contain fixed codes/stages, never raw provider/tool faults.
Malformed transport before an identifiable start exits nonzero without a
result; Main must synthesize that setup failure.

Offline validation from the repository root:

```sh
node node_modules/typescript/bin/tsc -p packages/agent-runtime/tsconfig.json --noEmit
node packages/agent-runtime/node_modules/vitest/vitest.mjs run --config packages/agent-runtime/vitest.config.ts packages/agent-runtime/src/plugin-run.test.ts packages/agent-runtime/src/plugin-run-sidecar.test.ts packages/agent-runtime/src/provider-retry.test.ts
```

The process suite compiles with `tsc` and bundles the entries, then runs the
same OAuth/pause/send/resume/Read/Edit/final fixture against fresh emitted and
packaged children using a loopback HTTP SSE provider and the real pi-ai adapter.
The parent bridge fixture does not test actual Rust filesystem permission or
Edit-anchor enforcement.
No real provider or desktop instance is used.
