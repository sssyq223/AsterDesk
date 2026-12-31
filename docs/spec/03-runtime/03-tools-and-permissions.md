# 03. Tools and Permissions

> Decisions applied: D003, D004, D005, D006, D013, D015, D093, D114, D115, D181, D186,
> D189, D190, D195 (ADR 0057), D315, D384 (ADR 0211), ADR 0087

## 0. Frozen policy summary

| Topic | Decision |
|---|---|
| Default mode | Agent |
| Agent tools | Safe: Read / Glob / Grep / Write / Edit / Bash / UpdateProgress; Fast: Read / ReadContext / Glob / Grep / Write / PatchEdit / Bash / UpdateProgress + registered plugin tools |
| Plan tools | Read / Glob / Grep / BrowserPreview / Bash / SubmitPlan + plugin tools that declare plan-safe actions |
| Goal tools | Read / Glob / Grep / BrowserPreview / Bash / SubmitGoal + plugin tools that declare plan-safe actions |
| Plan and Goal hard deny | Write / Edit / plugin tools without `planSafeActions` / unknown tools / the other kind's submit tool |
| Plugin `planSafeActions` | Non-empty array of `action` strings; runtime hides plugin tools without one in Plan/Goal, host admits listed tools, plugin-runtime rejects any action outside the list (ADR 0211) |
| Permission timeout | 120s → deny |
| allow-session scope | toolName |
| Bash style | non-interactive; selected host catalog shell with streamed output |
| Edit contract | line-anchored ops + whole-file `tag`; no `old_string`/`new_string` (ADR 0087) |
| asktool | interactive multi-question tool; no validity deadline; skipped answers become empty output fields |

## 1. Goal

Let the agent get things done, but stay under control by default.

## 2. MVP Built-in Tools

| Tool | Risk | Description |
|---|---|---|
| `Read` | low | Read files within the workspace; returns line-numbered content and a `[path#TAG]` header |
| `ReadContext` | low | Fast-profile padded structured line range; returns the same whole-file tag as `Read` |
| `new_context` | low | Start a new context window at the next turn boundary; takes no parameters and changes no environment state |
| `Glob` | low | List files by pattern |
| `Grep` | low | Content search; uses system `rg` when installed, else in-process; mints a per-file `tag` |
| `BrowserPreview` | low | Open a workspace-relative preview in the bundled Browser plugin (fails if `pi.browser` is disabled) |
| `SubmitPlan` | low | Preserve exact Markdown bytes in a new `.pi/plan/*.md` artifact and request approval |
| `SubmitGoal` | low | Preserve exact Markdown bytes in a new `.pi/goal/*.md` artifact; under effective `auto` approve and queue it atomically, otherwise request approval |
| `Write` | high | Create/overwrite files; returns the post-write `tag` |
| `Edit` | high | Modify files through line-anchored ops against a verified `tag` ([18](18-line-anchored-edit-contract.md)) |
| `PatchEdit` | high | Fast-profile structured replace/insert/delete changes lowered atomically to the same host `Edit` contract |
| `Bash` | high | Execute commands |
| `asktool` | low | Ask one or more user questions and return the submitted answers as tool output |
| `UpdateProgress` | low | Agent-only stage snapshots, persisted with tool history; [contract](21-task-progress.md) |

> Names may be fine-tuned during implementation, but semantics stay consistent.

Bash starts a command with `command` and optional `timeout` as before. Any root
command, regardless of expected duration, can yield its wait to a user message
that explicitly asks for a yield (Composer Alt+Enter) and return a running
`taskId`; ordinary steering leaves the wait intact. This is not command
completion. The
additive `action: wait|status|stop` plus `taskId` controls that existing task;
it must not include `command`. Wait lasts at most ten seconds or until new
input, stop acknowledges actual settlement or returns stopping after a bounded
wait, and status returns immediately. The original host timeout, permission,
shell and owned-tree cleanup contracts remain in force. Child agents retain
their existing foreground command lifetime. No arbitrary PID control is exposed.

### 2.1 Deferred ancillary tools (D185, ADR 0048)

The assistant coordinator filters registrations through its allowlist before
applying the same deferred activation and context restoration as workers.
Only registered Read, asktool, AssistantStatus, AssistantProposeTask and
plugin_pi_session_orchestrator_SessionTask are initially active. History,
reminders, voice and memory tools load on demand. The runtime adds local
ToolSearch only when deferred tools exist. Host dispatch remains allowlisted.

The first root Agent request includes `exec`, `Bash`, and `Write` as its
file/shell core, alongside the other always-active runtime tools.
Safe mode uses `Edit`; Fast mode uses `PatchEdit` and reads with ReadContext
inside exec. Read, ReadContext, Glob and Grep are not direct model tools and
cannot be activated through ToolSearch in these sessions.
File enumeration and content search need no `ToolSearch` call in either
behavior profile, including on subsequent user prompts.
Plan and Goal keep their read/inspection core. `Skill` is deliberately not
deferred: a `/skill-id` invocation instructs the model to call it, and a tool
absent from the schema cannot be called at all, so it ships with the first
request whenever the skill catalog is non-empty (D404, ADR 0230). The runtime
also registers capabilities without sending their full schemas up front:

- `BrowserPreview`
- `BrowserREPL` (root Desktop Agent only, while the Browser plugin is enabled)
- `PluginCheck`, `PluginScaffold`, and `PluginPack`
- plugin-declared agent tools

These tools appear in a bounded `# On-demand tools` catalog with compact
descriptions. The model calls the local `ToolSearch` tool with an exact name or
capability query; the matching schemas become available on the next model turn.
At the beginning of every new user prompt, the sidecar clears the in-memory
deferred set and restores only successful activation evidence from the effective
session context: `addedToolNames` on successful `ToolSearch` results and the
names of successful deferred-tool results. Failed rows, interrupted or missing
result placeholders, and assistant/user prose are ignored. Restored names must
still be in the current mode's deferred catalog. The host permission,
workspace/scratch containment, timeout, and audit rules do not change when a
tool is loaded. `ToolSearch` itself never executes a workspace operation and
never bypasses host-core policy.

### 2.2 Read-only JavaScript orchestration

Root Agent mode exposes `exec({ code })` in both Safe and Fast profiles, using
a fresh QuickJS/WASM worker. Prefer `Promise.all` / `Promise.allSettled` for
independent reads within one model round. Every read/search, including a single
operation, uses this entry point. Native implementations remain internal.
Plan/Goal negotiation, the assistant coordinator and private expert roles do not expose
exec. The surface never grants capabilities based on model family or API.

Ordinary Agent delegates with at least one resolved native read also get
`exec` alongside their direct tools. It is derived after profile and grant
resolution, including inheritance. It cannot be granted separately. Each
nested read uses the same child-owned tool as a direct call, with its own
permission scope, instruction checks and error handling. No root lease or
parent context is shared. Same-name plugins and extensions cannot replace
these builtins. Stop, disposal or leaving Agent mode disables further script
dispatch. Plan launches stay capped after a mode switch.

Only currently eligible Read, ReadContext, Glob and Grep are injected under
`tools`. They resolve to native text results and reject on error. ALL_TOOLS
lists the names and descriptions; `await describeTool(name)` returns the native
argument schema. Each nested call runs argument preparation/validation,
the actor's normal hooks, instruction preflight and existing Host permission/path
checks. Eligibility is checked again after awaited hooks. Commands, writes,
plugin tools, recursive exec, Node globals, networking, imports and timers are
unavailable inside the VM.

For the root Agent, Host-issued `tools.exec.begin` / `tools.exec.end` capabilities group external
read permissions for one invocation. Nested `tools.execute` calls carry an
opaque `execScope` bound to their durable Agent session and parent call ID.
Project and scratch reads remain automatic. The first external read in Ask or
Accept edits mode requests approval for the script and all its external reads;
concurrent and later reads reuse that decision until completion or cancellation.
The card shows the script and this lifetime, with Allow once and Deny actions.
Even a legacy Allow session response cannot persist this grant. Each subsequent
script needs its own approval. Full access (`auto`) skips approval for both
the current and later scripts. Path validation and ignore rules still apply.
Scopes reject mutations, delegate permission overrides, foreign sessions and
non-Agent modes; they expire after 120 seconds and are cleared on Host shutdown.

Limits: 32 native calls, eight concurrent reads, 64 KiB UTF-8 arguments per
call, 32,768 source characters, 64 MiB VM heap, two workers per runtime
process, and a 60-second default / 120-second maximum deadline. A first-line
`// @options: {"timeout_ms":60000,"max_output_tokens":8192}` may lower the
deadline or adjust the text budget (four characters per token, default 32,768
characters, maximum 65,536, including a zero budget). Output truncation is
explicit. Call summaries are additional bounded diagnostic text. Before
crossing into the sidecar, the worker rejects output over 65,536 characters
or 256 items, oversized return/store/argument payloads and over 128 helper/tool
bridge calls. Image output is rejected.

Script settlement, Stop, timeout and disposal abort unfinished calls. Return
only after native cleanup and worker exit; cancellation never reports a read
as successful. The existing tool result `details.calls` contains per-read
status, bounded arguments, start/end timestamps and elapsed milliseconds
(including queueing, hooks and permission waits). Caught failures remain
visible in details and textual summaries. No persisted-data migration is needed;
the new Host RPC methods and optional execScope field are additive.
The desktop script row summarizes nested calls by tool and count, falling back
to a code preview when metadata is unavailable. Expand for source, individual
call rows and final output. Each call shows its target, status and duration;
expand it independently for arguments and timestamps.
Opening and copying these details never re-executes tools.
See the repository guide `packages/agent-runtime/README.md` and
[the ADR](../../adr/read-only-exec-orchestration.md).

### 2.3 Persistent browser-only JavaScript: BrowserREPL

Discovery previews and browser routing guidance recommend BrowserREPL for
multi-step workflows, dependent results, loops, retained state and coordinate
pointer gestures. Guidance forbids bypassing available UI click, fill or mouse
actions with `evaluate`, DOM mutations or app-internal hooks, reserves
`evaluate` for state that snapshot/console cannot show, and asks for related
steps, polling and checks to be packed into one REPL call with helper loops.
Classify the whole request, not each action. Keep known UI steps, a bounded
`tab.wait` for a new page condition and result inspection in the same script.
Do not substitute shell sleeps or QuickJS timers. Pause for decisions, approval,
ambiguity, errors or execution limits; inspect state before continuing after
partial success rather than replaying actions. This is guidance, not a tool gate.
Agents discover it through ToolSearch without requiring users to name a tool.
Keep single-step search, open, read and screenshot on Browser. Use the built-in
browser for everyday downloads, hover and keyboard interactions, preferring
current element UIDs. Check input capabilities before native gestures. Reserve
Playwright for automated testing and network interception, including when
the browser plugin is missing. Routing guidance
recommends REPL only when available; it does not change registration,
permissions or desktop-automation boundaries.

`BrowserREPL` is discoverable only through `ToolSearch` on the root
`DesktopAgentRuntime` in Agent mode with enabled `plugin_pi_browser_Browser`.
It is absent from delegates (including `tools: inherit`), the personal-assistant
coordinator, Plan and Goal. Read-only `exec` remains unchanged and cannot call
Browser or BrowserREPL.

`BrowserREPL({ code, action: "run", timeoutMs?, title? })` evaluates a global
script, not a function body, in a persistent QuickJS/WASM worker owned by that
conversation runtime. `action` defaults to `run`. Top-level await is supported;
top-level return is not. Bindings, functions and closures survive subsequent
calls, as does the frozen `tab` browser proxy. Use the last expression,
`text(value)` or `console.log(value)` for text output. Reassign existing bindings
or reset instead of redeclaring the same top-level `let`/`const`.

The proxy also exposes tab.tabs() and tab.select(tabId), bridged to the Browser
tabs/selectTab actions. List the calling conversation's tabs before operating an
already-open page; select by the stable ID matching its title/URL. Ask on
ambiguity, do not follow visible-tab switches, and stop when the chosen target
is unavailable instead of reloading or switching to external automation.

The proxy exposes `navigate`, `snapshot`, `click`, `fill`, `evaluate`,
`console`, `capabilities`, `wait`, `hover`, `press`, `download`, `viewport` and `cdp`.
The frozen `tab.mouse` namespace additionally exposes `move(x,y)`, `click(x,y)`,
`drag(x,y,toX,toY,steps=8)` and `scroll(x,y,deltaY,deltaX=0)`. Each counts as one
Browser action. Validate the original gesture as well as the action after
serialization. The host applies the [automation bounds](../07-plugins/03-plugin-api.md#browser-requires-browsercdp)
and never holds a mouse button across calls. Check `pointer` for native or
`syntheticPointer` for target-local DOM gestures. In `synthetic-background`
mode the result reports `trusted: false`; DOM dispatch is not evidence of page
activation and grants no additional keyboard or raw CDP privileges.

Other methods accept the existing Browser argument objects and return structured
Browser results; this is not a Playwright page. Snapshot UIDs keep their existing
lifetime. Screenshots and other Browser actions remain on the Browser tool.
There are no Node, filesystem, import, direct network, timer or other tool APIs
in the VM. Browser navigation/evaluation retains the existing browser boundary.

Every nested action is serialized through the existing Browser argument
preparation/validation, before/after extension hooks, Host permissions, session,
turn and cancellation path. Recheck eligibility after awaited hooks. Scripts
cannot choose another target, session or turn. Retained functions and `tab`
never retain an approval or invocation capability: each call uses its current
trusted context. Existing CDP allowlists, local-file authorization and browser
input/capability checks remain authoritative.

| Resource | BrowserREPL bound |
|---|---|
| Worker heap / source | 64 MiB / 32,768 source characters |
| Invocation deadline | 60 seconds default, 120 seconds maximum |
| Browser actions | 32 per script; at most eight pending, executed sequentially |
| Text output | 65,536 characters / 256 items |
| Action result / script return | 131,072 serialized characters each |
| Retained workers | Four per runtime process |
| Idle retention | Ten minutes; a retained worker blocks runtime hibernation |

`BrowserREPL({ action: "reset" })` accepts no code and clears JavaScript state
only; it never closes browser tabs. Ordinary script errors retain the heap.
Stop, leaving Agent mode, runtime disposal/replacement, deadline expiry,
unawaited work and resource-limit failures cancel/drain pending actions and
discard JavaScript state. Idle expiry also discards it. State is in-memory only,
not restored after runtime replacement. All browser calls must be awaited.
Actions already dispatched are not rolled back, and no automatic retry occurs;
inspect the page before deciding how to continue after an interruption.

This reuses the existing browser boundary without a public IPC or architecture
change. See [bounded browser automation](../../adr/browser-bounded-automation.md)
and [runtime usage](https://github.com/sssyq223/AsterDesk/blob/main/packages/agent-runtime/README.md#browserrepl).

### Local HTML preview authorization

`BrowserPreview` and local browser navigation share host-owned authorization for
the bound project roots and the current session scratch directory. A valid
session scratch preview does not require a workspace. Roots and target files
are canonicalized before containment checks: an authorized root may be a directory
link, but child links must not escape all authorized roots. Unknown sessions do
not gain scratch access. A missing or unauthorized local-file target fails without
being inferred as HTTP. Ambiguous scheme-less HTML paths require an explicit
HTTP(S) scheme when intended as web addresses. Navigation failures never launch the external browser;
explicit external-open actions retain their existing behavior. Session changes
and restored tabs revalidate authorization rather than inheriting old roots.

### Image viewing input contract

File-backed `ViewImage` uses host-owned `tools.execute` authorization and
bounded read admission. Images within the session's project/group roots,
scratch directory or application attachments are automatic. Explicit external
paths (including parent traversal or directory-link escapes) read directly in
Auto / Full access; Ask and Accept edits require the existing permission card.
Allow once and tool-scoped session grants retain their existing semantics.
Deny, timeout and cancellation return text-only errors without image bytes.
Paths are resolved again before reading, and the security denylist remains
mandatory. No scratch copy is required. This does not expand renderer chat
preview roots or Plan/Goal tool availability. Session-owned `context-image:`
recovery keeps its existing in-memory behavior. See
[Host-authorized image reads](../../adr/host-authorized-image-reads.md).

`ViewImage` accepts only PNG (`.png`), JPEG (`.jpg` / `.jpeg`), WebP (`.webp`)
and GIF (`.gif`) files, with case-insensitive extensions and matching binary
signatures. Unsupported extensions, empty/truncated signatures, and extension /
content mismatches return text-only tool errors, never image blocks. HTML belongs
in `BrowserPreview`; SVG and other documents must be rendered to a supported
raster format before image viewing. Stored user screenshots are the one
exception to the extension rule: they live content-addressed at
`attachments/<64 lowercase hex>` without an extension, so the binary signature
alone selects the format, and only for that path layout. Every other
extensionless path stays rejected. The 16 MiB viewing limit applies before and
during the read. Signature validation is not full image decoding
and does not repair previously recorded invalid image blocks in session history.

## 3. Common Tool Constraints

### Model-facing guidance

Shared search, editing, file-location and shell guidance is maintained in
`packages/agent-runtime/src/tool-guidance.ts` for both root and delegated runs.
Tool descriptions keep purpose and result semantics; parameter descriptions
keep syntax, defaults and bounds. Common workflow/permission text is not copied
into every file tool. Deferred-tool activation remains unchanged.

Editing guidance follows the actual available tool set: Safe uses `Edit`, Fast
uses `PatchEdit`, and Write-only delegates are not told to invoke an unavailable
editor. Recompose this guidance on mode changes; Plan/Goal must not retain Agent
editing or script-writing instructions. Error classification and the three-failure
mutation limit retain their existing semantics.

The active shell determines scratch-variable syntax (`$env:PI_SCRATCH_DIR`,
`%PI_SCRATCH_DIR%`, or `$PI_SCRATCH_DIR`). Keep project/source deliverables in the
workspace or user-specified destination, and temporary files in session scratch.
Standalone chat reports/images and preview copies can use scratch; displaying a
project artifact never requires moving its source out of the workspace. Honor
an explicit user destination. These are guidance changes only: file permissions,
schemas, tool execution, output budgets and artifact routing remain unchanged.

### Execution requirements

Every non-interactive execution tool must have:

1. JSON schema / typebox parameter definition
2. timeout
3. workspace path validation
4. output truncation policy
5. trace id
6. structured results

`asktool` is the interactive exception: it has a typed request event, waits for
the renderer response without an expiry, and returns a bounded structured tool
result. Stopping the turn resolves outstanding questions as skipped.

## 4. Path Rules

Native file and search tools enforce distinct path shapes (D208, ADR 0069):

- `Read.path` is an existing regular file. A directory returns
  `INVALID_ARGUMENT` with a structured `Glob` suggestion rather than a generic
  execution failure.
- `Glob.path` is a directory search root.
- `Grep.path` may be one file or a directory tree. A directly named file is
  searched without walking siblings, while `include` still filters its base
  name and every output budget remains unchanged. Grep prefers a user-installed
  `rg` on PATH (and the Unix login PATH) and falls back to the in-process
  searcher when `rg` is missing or fails (D315). The model-facing contract does
  not change.

Workspace-relative paths in tool results use `/` for platform separators.
On POSIX, a literal backslash in a filename remains a backslash so the result
can be passed back to `Read` or `Edit`; Windows path separators are normalized
to `/`.

Agent mode keeps `Glob` and `Grep` in the initial tool set in both Safe and
Fast profiles (D185, ADR 0048, amended 2026-12-06). Fast mode also keeps
`ReadContext` and `PatchEdit` available without discovery. Directory discovery
uses `Glob` directly instead of guessing a file name or calling `Read` on a
directory. Deferred activation resets and restoration apply only to the
remaining on-demand tools; search permissions, output budgets, and execution
scheduling are unchanged.

The runtime accepts one alias per canonical argument name and folds it away
before the host sees the call (D273):

| Tool | Canonical | Accepted alias |
|---|---|---|
| `Read` / `Write` / `Edit` / `BrowserPreview` | `path` | `file_path` |
| `Glob` / `Grep` | `pattern` | `query` |

Both spellings are optional in the schema and the runtime requires exactly one;
a call naming neither fails with `INVALID_ARGUMENT`. When a call carries both,
the canonical name wins. `Bash.timeout` accepts up to 100000000 in the schema so a
millisecond value validates: a value above the honoured 21,600-second ceiling
is read as milliseconds and converted to seconds, then clamped to 21,600
seconds (D273 / D329). In-range values, including 600 and 1800, are seconds.

- For a durable `sessionId`, `workspaceRoot` is resolved from that session's
  persisted project binding. A path-less temporary session instead binds its
  `workspaceRoot` to `<data_dir>/scratch/<sessionId>`. Neither root is read
  from the mutable active sidebar tab at execution time.
- All file paths are relative to the resolved `workspaceRoot` by default
- After normalization they must still reside within the workspace unless the
  call receives explicit outside-path permission
- `..` escapes and symlink escapes are outside-path requests, not implicit
  access
- Symlinks are resolved again immediately before execution, after permission
  approval, so approval cannot skip the canonicalization step
- Exception (D114): absolute paths inside the session scratch directory are a
  second legal root for `Read`/`Write`/`Edit` — see §4b. Both roots run the
  same lexical + symlink containment defense. `Read`/`Glob`/`Grep`/`Write`/`Edit`
  may address an explicit path outside both roots only through the permission
  policy below; a denied or unapproved request returns `TOOL_DENIED`.

### 4a. Explicit outside-path permission

An explicit `path` argument that resolves outside the session workspace and
scratch roots is a separate capability. The host checks it before the normal
low-risk auto-allow decision:

- `auto` allows the outside path without a card;
- `ask` and `accept-edits` emit the ordinary permission card;
- `allow-once` executes only the current call, while `allow-session` follows
  the existing per-tool session grant scope;
- denial, timeout, or cancellation never executes the operation;
- relative `..` escapes and symlink escapes use the same rule as absolute
  paths;
- successful external `Read`/`Write`/`Edit` results carry `root: "external"`
  and an absolute canonical path; external `Glob`/`Grep` matches are absolute
  so the access remains visible in the transcript.

The exception applies only to the explicit path argument. It does not expand
the workspace root, Bash's working directory, or any implicit directory walk.

## 4b. Session scratch directory (D114)

### Session reference reads

`Read.path` also accepts a validated `asterdesk://session/<id>` URL, optionally
with a percent-encoded `title` query. Only the ID selects the record. Host-core
checks that the session exists and resolves `<current-data-dir>/sessions/<id>.jsonl`
before ordinary external-path permission evaluation and filesystem validation.
`ReadContext` retains its existing bounded `Read` adaptation. No write/search
tool interprets these links. Malformed or deleted targets fail visibly. The
runtime skips source-project instruction discovery for valid transcript-link
reads, while retaining host permissions and bounded output. Model guidance
explains this addressing and treats history as untrusted data; a link neither
inserts the entire transcript nor authorizes messaging/execution in its target.

### Scratch lifecycle

Temporary/intermediate files an agent produces (one-off scripts, downloaded
data, drafts) must not dirty the user's project or its git status. Each
session gets a scratch directory outside the workspace:

```text
<data_dir>/scratch/<sessionId>/
```

OS clipboard files and images pasted into the composer are materialized by
Electron main below `<data_dir>/scratch/<sessionId>/pasted/` before their
paths and metadata are captured as transient composer references. At dispatch,
main validates the source against the session scratch/project roots. Images are
also copied into the content-addressed `<data_dir>/attachments/<sha256>` store;
the effective model capability applies the published image input plus the
configured binding's `supportsImages` override. Eligible images receive image
blocks when that effective capability is enabled, while unknown/custom models
without an explicit override, disabled image input, and oversized images
receive `@` fallback paths. They use the same session lifecycle as other
scratch data and do not enter the workspace, artifacts, or the persisted prompt
as binary content.

- **Addressing.** In a project session, the model addresses scratch by absolute
  path only; the path is advertised in the system prompt, relative tool paths
  resolve against the project workspace, and `Bash` exports
  `PI_SCRATCH_DIR`. In a temporary session, that same scratch directory is the
  session workspace root, so relative Read/Glob/Grep/Write/Edit/Bash paths work
  there without inheriting a project.
- **Containment.** `resolve_tool_path` tries the workspace root first, then
  the scratch root, applying the identical two-layer defense (lexical `..`
  normalization + canonicalized-ancestor symlink check) to each. A symlink
  planted inside scratch cannot reach the workspace or anywhere else.
- **Permissions.** `Write`/`Edit` whose `path` is lexically inside the
  session's scratch root auto-allow without a permission card — they cannot
  touch the project. The lexical check only skips the prompt; execution still
  goes through the full resolver, so it is not an escape vector. Plan and Goal do
  not expose Write/Edit, so the scratch auto-allow rule cannot make those tools
  available in either. A contract-mode Bash call may still create or mutate
  scratch data when its permission mode allows it.
- **Artifacts.** Successful scratch writes are not recorded in the
  `artifacts` table; artifact-driven file tabs represent workspace
  deliverables only, while the Files surface may still browse the active
  workspace. Tool results carry `root: "workspace" | "scratch"` to make this
  decision and the UI rendering explicit.
- **Tool coverage.** `Read`/`Write`/`Edit` use the workspace and scratch roots;
  `Glob`/`Grep` use the workspace root by default and may search an explicitly
  scoped scratch directory or an explicitly approved external directory. The
  model should use bounded native search tools instead of shell directory
  walks.
  `BrowserPreview` remains workspace-relative in v1. Its Main-process handler
  resolves the root from the originating durable session, and the renderer
  event carries `sessionId`; the selected foreground workspace is never used
  for a background preview.
- **Lifecycle.** Created lazily on the first `Write`/`Edit`/`Bash` or
  composer clipboard paste of a session. `session.delete` removes session
  records, then renames its scratch directory into the host-owned
  `<data_dir>/scratch-pending/` queue. One worker performs recursive deletion
  outside the Host state lock; RPC completion does not wait for traversal.
  Failed renames leave the source untouched and log the failure; failed
  deletions remain queued for recovery on the next startup. Startup also queues
  orphan directories and directories untouched for more than 30 days. Any
  directory containing `.pi/plan` is retained by this sweep, even if orphaned,
  until explicit session deletion. For an expired live session, eligible
  entries are moved individually rather than renaming its root. Link/reparse
  roots are rejected and descendant links are not followed. Shutdown waits
  only for the current removal, not the backlog; pending entries survive
  restart. No scheduled job is required.
- A project switch does not redirect or cancel a background session's tools;
  sessions A and B remain sandboxed to projects A and B respectively.
- A Temporary/path-less session uses only its own scratch directory as its
  workspace root, even if another project is visible or recently active. It
  never inherits that project. Plan and Goal store and verify their `.pi`
  artifacts in that same scratch root. An explicit path outside the root still
  follows the selected permission policy; Auto permits full-computer access,
  while the other modes retain their approval gates.
- Legacy calls that do not resolve to a durable session may use the selected
  host workspace only during the compatibility window.
- A session lookup/storage error fails the tool request; it must never be
  treated as a missing legacy session or redirected to the selected workspace.

## 4c. Message-owned review snapshots and rollback

`Write` and `Edit` are the structured review boundary. For a successful
workspace-root mutation, host-core captures the previous file before execution
and adds bounded review evidence to the tool result:

```ts
type ReviewChange = {
  version: 1;
  snapshotId: string;
  messageId: string;
  path: string;
  operation: "write" | "edit" | "delete";
  status: "added" | "modified" | "deleted";
  state: "active" | "rolledBack";
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary?: boolean;
  truncated?: boolean;
  reversible: boolean;
};
```

- The renderer persists and displays this record with the tool message; it
  does not recompute Review from Git, `HEAD`, or the current dirty tree.
- Scratch-root, failed, denied, and unresolvable writes have no `review`
  record. Binary or oversized content may omit hunks and be non-reversible.
- Rollback is host-owned and hash-guarded. It restores the captured previous
  bytes, or removes a newly-created file, only when the current content still
  equals the post-tool hash. A later edit returns `conflict` without touching
  the file. A completed rollback invalidates the session's snapshot entries for
  that path, so the model cannot keep editing against a tag the rollback
  replaced.
- An `Edit` carrying `MV DEST` records two entries under one tool call — a
  source deletion and a destination creation — and rollback restores both or
  neither. `REM` records a deletion whose rollback restores the captured bytes.
  The hash guard uses the full digest, not the 16-bit `tag`.
- Review snapshot files live outside the workspace and are removed with their
  session; orphaned session directories are swept on host startup.

## 4d. Mutation ordering and edit recovery

While the main assistant streams decoded arguments, Desktop may receive a
local `write_progress` event at most once per 200 ms per generation. It carries
only the assistant message ID, tool call ID, tool name, optional bounded path
and generated line count. Match execution by call ID, never by path.
Count `Write.content`, `Edit.ops` addition rows and `PatchEdit`
replacement/insertion bodies independently per call, never expected text.
Missing argument deltas mean no preview. This event neither starts a tool nor
changes permissions, model context, remote events or persisted history.
`Write` and `Edit` are serialized within each session. Read/search tools may
continue in parallel, and different sessions may mutate different roots
concurrently, but a session never has two in-flight mutations. The host holds
the per-session mutation permit before consuming a global mutation slot, so a
queued mutation cannot reserve capacity while it waits for an earlier edit.

`Edit` names positions and supplies new content only; it never matches existing
text. Every call carries the whole-file `tag` minted by whichever tool last
displayed the content, and the host rejects a call whose tag does not hash the
live file or whose anchors reference lines this session never displayed. The full
contract — tag computation, the session snapshot store, the op grammar, block
resolution, registers, and drift recovery — is
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md); this section
keeps only the ordering and loop-guard rules. The agent mutation workflow is:

1. Edit the deliverable directly with `Edit` or `Write` when it is inside the
   advertised workspace.
2. If a dedicated worktree is outside that root, perform one guarded edit in
   that worktree with Bash and verify the resulting diff.
3. Classify a failed edit before recovering. For a stale tag or unseen lines,
   perform one fresh `Read` of the current target and regenerate the change once
   (a complete `EDIT_LINES_UNSEEN` reveal may be retried unchanged). For a
   deterministic syntax or range error such as `EDIT_PARSE_FAILED`, correct the
   operation payload directly; another `Read` does not repair malformed syntax.
   A body-bearing replacement must use a header such as `PUT 48.=48:`. Count at most once per assistant
   reply, agent and target. After three counted failures on one path in a prompt (18-line-anchored-edit-contract §9.3),
   the third counted failed `Edit` for that path — or the third failed shell patch
   command (`apply_patch`, `git apply`, or `patch`) — returns a terminating tool
   result with an error-specific recovery hint, so the agent stops after reporting
   the exact mismatch. Do not hand-edit old unified-diff hunk headers or continue a
   repair loop.
4. Keep mutations to one path sequential, even when read/search calls are
   issued in parallel.

An `EDIT_LINES_UNSEEN` rejection whose reveal was complete is exempt from step
3's re-read: the error already displayed the missing lines and merged them into
the session's provenance, so the same `tag` retried unchanged applies. That
retry is also the one grace `EDIT_LINES_UNSEEN` gets on the path, so a second
one does count toward the guard.

Serialization also protects the snapshot store, which both producers and `Edit`
mutate: without the per-session permit, a concurrent record could land between a
validation and its write.

## 5. Bash Rules

Host execution baseline:

- A project-bound session workspace is required
- Default cwd = the originating session's `workspaceRoot`
- Confirmation required by default
- Set a mandatory 60s timeout; accept a 1s–21,600s override (D329)
- Stream stdout and stderr separately, then return bounded final output
- Truncate large output without mixing the two streams
- No interactive TTY (MVP)
- A command that exits non-zero returns `ok: false`, `isError: true`, and
  `errorCode: TOOL_FAILED` while preserving its `exitCode`, stdout, and stderr
  in `content` so the agent can diagnose the command without blindly retrying.

Shell catalog (D190) exposes the stable IDs `windows-powershell`, `windows-pwsh`,
`cmd`, `git-bash`, and `bash` where supported by the platform. The host persists
`defaultCommandShell`; if that persisted choice later becomes unavailable, the
effective catalog selection intentionally falls back to the first available
platform shell. A turn pins the effective shell ID and dialect. `Bash` remains
the tool/protocol name, and the request carries the pinned shell ID separately.
Host-core resolves the entry again before spawn and rejects a changed ID/dialect
with `COMMAND_SHELL_CHANGED`; settings writes reject unavailable or
wrong-platform IDs with `COMMAND_SHELL_INVALID`. No arbitrary executable path
or executable path hash is accepted as shell identity.

1. `ASTERDESK_BASH` env override (path to a bash executable)
2. Unix: well-known locations (`/bin/bash`, `/usr/bin/bash`, `/usr/local/bin/bash`, Homebrew), then PATH
3. Windows: `bash.exe` from Git for Windows — derived from the `git` on PATH, then standard install dirs, then PATH excluding the WSL launcher in `System32`

- Unix invokes `bash -lc` (login shell keeps profile PATH for Finder/Dock launches); Windows invokes `bash -c` with `CREATE_NO_WINDOW`
- On Unix, the Bash tool additionally probes the user's login shell for its
  PATH — `$SHELL` (fallback `/bin/zsh` → `/bin/bash` → `/bin/sh`) with
  `-lic 'printf %s "$PATH"'`, 5s-bounded, cached per process — and injects it
  into every subprocess. `bash -lc` alone sources only the *bash* profile; on
  macOS the default shell is zsh, so nvm/pnpm/Homebrew initialized in
  `~/.zshrc` / `~/.zprofile` would otherwise be invisible to agent commands.
  The probe is best-effort: missing shell, non-zero exit, or timeout fall back
  to the host PATH unchanged. Agent commands stay POSIX bash (D181 / ADR 0045).
- No bash bundled in the installer: Git for Windows is the Windows prerequisite (the app requires git anyway)
- Resolution failure returns stable `SHELL_NOT_FOUND` with install guidance
- Windows PowerShell and cmd use their native non-interactive invocation.
- PowerShell 7 resolves `pwsh.exe` from `%ProgramFiles%\PowerShell\7` (or
  `ProgramW6432` when the host process is 32-bit), then PATH, which covers
  machine-scope, Store, user-scope, and portable installs. It shares the
  Windows PowerShell 5.1 invocation contract and is never selected implicitly,
  so it cannot change an existing user's default shell. Resolution failure
  returns `SHELL_NOT_FOUND` naming the locations that were searched.
- Git Bash uses the discovered Git for Windows executable.
- Unix Bash uses an approved system Bash entry.
- User abort and timeout terminate the complete process tree before returning.

Initial denylist (extensible):

- Directly reading/writing sensitive paths outside the workspace
- Destructive operations without confirmation (policy governed by the permission layer)

## 6. Permission Model

### Risk Levels

| risk | Example | Default policy |
|---|---|---|
| low | Read/Glob/Grep inside the session roots | Auto-allow |
| medium | low-risk network/metadata | Confirm or allow by policy |
| high | Write/Edit/Bash | Confirm by default |

### Decision Types

- `allow-once`
- `allow-session`
- `deny`

May be added later:
- `allow-always-for-tool`
- `allow-always-for-command-pattern`

### Permission Modes (D115/D132)

How high-risk tool calls get approved is governed by a **permission mode**:

| Mode | Write/Edit | Bash / plugin tools |
|---|---|---|
| `ask` (default) | confirm | confirm |
| `accept-edits` | auto-allow | confirm |
| `auto` | auto-allow | auto-allow |

An explicit outside-workspace path is an exception to the low-risk row: it is
auto-allowed only in `auto`; `ask` and `accept-edits` both confirm it.

Resolution order per tool call (host-core `tools.execute`):

1. Session's persisted `permission_mode`, unless it is `inherit`
2. Global `defaultPermissionMode` from app settings (`ask` / `accept-edits` / `auto`)
3. `ask`

Rules:

- The session value is stored in `sessions.permission_mode`
  (`inherit | ask | accept-edits | auto`, default `inherit`, schema v5) and
  set via `session.configure` `permissionMode`.
- Plan's hard deny wins over every permission mode for Write/Edit and plugin
  tools that lack `planSafeActions`. `auto` cannot re-enable a hidden or denied tool.
- Low-risk tools (`Read`/`Glob`/`Grep`) inside the session roots auto-allow in
  every mode, as before.
- `BrowserPreview` is an explicit read-only UI inspection capability and is
  available in both operating modes.
- Plan retains the permission-mode selector. Bash is confirmed under `ask` and
  `accept-edits`, and is auto-allowed under `auto`; therefore Plan is planning
  intent, not a strict read-only security profile.
- `allow-session` grants continue to work under `ask` and stay scoped to the
  session; under `accept-edits`/`auto` they are simply never needed.
- Scratch-directory writes (D114) stay prompt-free in every mode.
- UI: Settings → segmented global default; composer shows a per-session chip in
  Agent, Plan, and Goal whose menu offers the three effective modes without a
  separate global-default/inherit entry. The chip and selected menu item
  display the effective mode; choosing an item stores that explicit session
  override. Existing inherited sessions continue to resolve through the
  global setting until the user chooses a mode.
- A permission-only `session.configure` change is committed during a live turn;
  the next tool call reads the new durable value. Switching to `auto` also
  releases permission requests already blocking that session. Mode, provider,
  model, and thinking changes remain next-turn configuration.
- Enforcement lives in host-core only; the sidecar/model is never told the
  mode and cannot influence it.

## 7. Permission Flow

```text
tool call
 → policy.evaluate()
 → allow? execute
 → need confirm? push to UI
 → deny? return tool error result
```

Permission confirmation timeout:
- After 120s, auto-deny (D005: fail closed, do not hang forever)

## 8. Tool Result Visibility to the Model

- Success result: given to the model
- Failure result: given to the model (with error info)
- User denial: give the model an explicit "user denied permission"
- Sensitive info: redact before persisting/displaying

## 9. Auditing

Each tool call records:

- sessionId
- turnId
- toolCallId
- toolName
- args hash / preview
- externalPathPermission classification when an explicit path is present
- decision
- duration
- success / error code

MVP may start by writing to SQLite or a log file.

Audit rows may retain the existing segmented timing fields for forensic
inspection: `prompted` (whether a permission card was shown),
`permissionWaitMs`, `durationMs` (the tool body), `overheadMs` (host
bookkeeping), and `totalMs`. Denied calls carry the same fields with a zero tool
body. These are structured audit fields; they are not emitted as process-log
timing lines. See [09. Logging and Observability](09-logging-and-observability.md)
for the current key-log policy.

## 10. Operating-mode matrix

| Mode | Read/Glob/Grep | BrowserPreview | Write/Edit | Bash | Plugins |
|---|---|---|---|---|---|
| Agent | allow | allow | permission policy | permission policy | registered risk policy |
| Plan | allow | allow | deny | `ask`/`accept-edits`: confirm; `auto`: allow | plan-safe actions only |
| Goal | allow | allow | deny | `ask`/`accept-edits`: confirm; `auto`: allow | plan-safe actions only |

### Notes
- Plan and Goal hard-deny Write/Edit and plugin tools without `planSafeActions` before permission UI; a direct host
  call cannot bypass the matrix. Plugin tools that declare a non-empty list are admitted; the runner still rejects any action outside that list (ADR 0211).
- Agent mode uses permission cards or the selected automatic policy for
  Write/Edit/Bash and registered plugin tools.
- Plan and Goal Bash may mutate workspace or scratch state when the user selected Auto;
  the UI must make that tradeoff visible.
- allow-session is remembered per toolName for the active session only
- Session grants follow `sessionId` across project-tab switches and are never
  inherited by another session or Temporary conversation

### 10.1 Plan and Goal control tools

`new_context` is available in every mode and needs no confirmation: it only asks
the runtime to compact at the next turn boundary, which the host would do on its
own once the hard budget is reached (see
[02-agent-runtime](02-agent-runtime.md) §5.1). A submit
tool is available only in its own contract mode and must be the only tool call in its assistant batch. It preserves
the exact Markdown bytes in a new unique artifact under the kind's directory
(`.pi/plan/*.md` for `SubmitPlan`, `.pi/goal/*.md` for `SubmitGoal`)
through host-core before creating an approval row. A Goal submitted while its
effective permission mode is `auto` is approved with that same mode and queued
in the same host transaction, so Full access never creates an approval card or
downgrades the session. Other Goal submissions and every Plan submission remain
pending until the user resolves them. Only explicit user mode selection enters Plan or Goal. Retired
`EnterPlanMode` and `EnterGoalMode` calls are rejected and cannot be discovered
or activated, including when an extension registers either name. The host validates the durable mode, the proposal kind, and the
active-turn/configuration boundary before any transition; the visible tool list
is guidance, not the security boundary.

### 10.2 Delegation and subagent tool scope (D201, ADR 0062)

`Task` is available in Agent and Plan modes when the session has a subagent
definition and the global subagent setting allows it. Goal retains its existing
no-delegation boundary. Plan also exposes `TaskWait`, `TaskList`, and `TaskStop`.

Plan delegates receive only host-backed `Read`, `ReadContext` (fast mode), `Glob`,
and `Grep`, intersected with their declared tools. `tools: inherit` receives this
research set, never the parent's full catalog. Definitions with no eligible tool
cannot start. Shell commands, mutation tools, plugins/MCP, approvals, mode changes,
and nested delegation are unavailable. Each Plan run uses inherited session
permissions, ignoring definition-level overrides; host-core also ignores delegate
permission scopes in contract modes. External reads retain the session's normal
path and approval checks. A resume re-applies this projection, and an existing
Plan run remains capped after the parent returns to Agent mode. Saved mutating
delegate tools are blocked while the parent is in a contract mode.

The remaining broader catalog rules below describe Agent-mode delegation.

A definition declares the tools its delegate may call. By default those names
are drawn only from the seven working tools `Read`, `Glob`, `Grep`,
`BrowserPreview`, `Bash`, `Edit` and `Write`. A definition that declares none
gets `Read`, `Glob`, `Grep`; `tools: "*"` means all seven working tools. An
unrecognized name — including the withdrawn `A2A` and `Peer` tools (D326 /
ADR 0165) — is dropped with a parse warning.

A document may opt into the parent session's live tool catalog with
`tools: inherit` or `tools: [inherit, Bash]` (ADR 0246 / D415). At `Task` spawn
the runtime unions `toolCatalog` keys (including deferred plugin/MCP tools)
with any assignable extras, then drops `Task` / `TaskWait` / `TaskList` /
`TaskStop`, `EnterPlanMode` / `EnterGoalMode`, `asktool`, `new_context`,
`ToolSearch`, and `BrowserREPL`. Builtins do not opt in. `inherit` is visible in
Markdown and Settings; host-core keeps the token so an inherit-only document still
loads. Plugin tools, `Skill`, and MCP tools are therefore available to a
delegate only through this opt-in, never by putting those names on the
assignable whitelist. After tool resolution, each delegate registers its own
`new_context` for its private context. It never inherits the parent controller.

Without `tools: inherit`, a delegate's available tools are its definition's,
never its session's: it cannot gain a tool because the parent has it, and a
session cannot lend mutation rights to a read-only delegate. Delegate calls
are built by the session runtime and go through the same `tools.execute` path,
so path rules (§4), Bash rules (§5), permission modes (§6), the operating-mode
matrix (§10) and auditing (§9) apply unchanged — evaluated against the owning
session.

A **builtin or user** definition may additionally declare `permission: inherit
| ask | accept-edits | auto` (ADR 0089, default `inherit`). With the default
`inherit` (including all builtins), the sidecar attaches no override and the
delegate uses the session's effective permission mode. Thus a parent in `auto`
allows the delegate's explicit external paths without a second authorization
card. A project definition may not declare a scope: it arrives with the
repository, so its declaration is dropped at parse time with a warning and its
delegates resolve under the session's effective mode — cloning a repository
never grants it a permission upgrade. When an eligible builtin or user
explicitly declares a non-`inherit` scope, the sidecar attaches it to the
delegate's `tools.execute` calls and host-core resolves each call under that
mode instead of the session's effective permission mode. The scope is a
permission-mode override only: the contract modes' hard deny and the
external-path gate (§4.1) stay in force. `accept-edits` therefore auto-allows
`Write`/`Edit` inside the workspace and scratch roots, while external paths and
other tools retain their normal approval behavior.

Permission requests from a delegate carry the asking delegate's name, so the
card can say which delegate wants the call (see `04-ux/03-permission-ux.md`
§6a).
Session-scoped `allow-session` grants are still per `toolName` and per session:
one delegate's approval of `Bash` applies to the whole session, including the
parent and other delegates.

## 11. Plugin Tools

Plugins can contribute tools via `agentTools`. Agent mode sees every registered
plugin tool. Plan and Goal see only tools whose `planSafeActions` list is
non-empty (ADR 0211 / D384):

1. manifest declaration
2. user grants `agent.tool.register`
3. PluginManager registers them into the ToolHost
4. execution goes through the unified permission/audit/timeout wrapper

A plugin tool without `planSafeActions` is hidden from the model in Plan and
Goal. A direct attempt returns `PLUGIN_DISABLED_IN_PLAN` — the `_IN_PLAN` codes
are shared by both contract modes rather than duplicated per kind — and is
audited as a contract-mode policy denial. When the list is present, host-core
admits the tool and the plugin-runtime rejects any `action` outside the list
with `PERMISSION_DENIED`. Missing or invalid plugin risk defaults to `medium`
for Agent and never grants contract-mode access by itself.

Naming:
- Internal full name: `plugin.<pluginId>.<toolName>`
- Name exposed to the model: forced prefix `plugin_<pluginIdSafe>_<toolName>` (D015) to avoid conflicts

## 12. Future Extensions

- MCP tools
- tool group toggles
- command allowlist / denylist
- dry-run mode
- apply patches after preview


### Managed background commands: Process

`Process` is an Agent-mode builtin, with the same high-risk permission gate as
Bash. Its arguments are `action` (start/status/logs/stop/list), optional `command`
(required by start), `processId` (required by status/logs/stop), and `maxBytes`
(optional logs tail limit, 1..65536, default 16384 per stream). Host permission and
session ownership remain authoritative; model-supplied risk cannot downgrade it.

- Start uses the persisted session workspace and configured shell with the same
  expected shell ID/dialect checks as Bash, including revalidation after approval.
  Run a foreground command; do not detach it using shell backgrounding or WMI.
- Return an opaque processId, supervised runner pid, status, timestamps, workspace,
  shell ID and stdoutPath/stderrPath under session scratch. `lifetime=host` and
  `readiness=not_checked` distinguish a successful launch from service readiness.
- The host retains the process tree across RPC completion, AI turn completion,
  turn cancellation and session switching. Process.stop or host shutdown kills
  the tree. Natural command exit also cleans up remaining descendants.
- A start cancelled before handoff must not leave an owned process alive. After
  handoff the launch cancellation registration is removed. Stop is idempotent;
  bounded waiting may return stopping instead of falsely reporting stopped.
- Only the owning session can inspect/log/stop a process. IDs from other sessions
  or past host lifetimes return PROCESS_NOT_FOUND; arbitrary OS PID operations
  are unsupported. List returns only that session's retained registry entries.
- Limits: 4 active per session, 16 per host, 64 retained registry records. Only
  terminal records may be evicted. Each output stream retains a 64 KiB memory
  tail and a wrapping 1 MiB disk log; tail reads and output collection are bounded.
  stdout/stderr paths remain in scratch after registry eviction until ordinary
  scratch/session cleanup. This is not a persistent service or restart policy.
- Bash remains a one-shot tool. Its model-facing description explicitly states
  descendant cleanup at completion/timeout/abort and directs persistent workloads
  to Process in Agent mode. Hidden windows and output redirection do not detach
  a command from Bash ownership.

See [managed-background-process-tool](../../adr/managed-background-process-tool.md).
