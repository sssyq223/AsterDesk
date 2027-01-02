# 06. Host RPC Protocol

## Ephemeral plugin agent file leases

Main-only `pluginAgent.begin` accepts `{pluginId, runId, root?, paths?, readOnly,
tools, timeoutMs}` and returns `{leaseId, tools}` with native tool definitions.
`pluginAgent.check({leaseId})` revalidates live ownership/grants/workspace;
`pluginAgent.execute({leaseId, toolCallId, toolName, args})` executes one admitted
native file request; `pluginAgent.end({leaseId})` idempotently revokes the lease.
Check/end return `{ok: true}`. Inputs reject unknown fields. These methods are
absent from the ordinary session sidecar Host allowlist and never trust a
plugin-supplied lease or workspace. Main supplies identity from its loaded
instance. No session/database row or durable edit receipt is created. See
[independent plugin runs](../07-plugins/plugin-agent-runs.md).

## Expert delivery and confirmation

The scoped sidecar bridge routes `experts.beforeTurnFinish` and
`experts.confirmations.request` to Main, not directly to Rust. Both require
an active primary invocation. Main verifies the turn and candidate digest,
uses the validated check's own card and supplies only its matching reply.

Main-only Rust methods under `experts.confirmations.` take `sessionId`:
`create` adds `turnId`, `binding`, `checkId`, `candidateDigest` and
`confirmation`, returning `{ card }`; `get` returns `{ card }` or `{ card: null }`.
`resolve` adds `confirmationId`, `actionId`, optional `note` and returns
`{ reply }` once. `interrupt` adds `turnId`; `dismiss` adds `confirmationId`.
Both return `{ ok: true }`. The host rechecks live authorization on creation,
read and reply. A read that detects revocation can interrupt the waiter.

## Trusted context strategy cache

The bound local sidecar proxies `contextStrategy.open`, `.begin`, `.cancel`,
`.close`, `.read`, `.validate`, `.write`, and `.history`. All require an exact
`sessionId` matching that sidecar plus `pluginId`, `strategyId`, and UUID
`leaseId` and positive safe-integer `leaseGeneration`; every method except
`open`/`close` also takes UUID `operationId` and `operationGeneration`. The
embedding proxy stamps authoritative `sourceGeneration` per sidecar transport;
sidecars cannot choose it. Lease generations increase across coordinators in
one sidecar, and operation generations increase within each lease. Host keeps
constant-space high-water marks instead of accumulating per-call tombstones.
`open` captures the currently selected, granted strategy. `begin` replaces the
active projection operation; data methods recheck the live owner and operation
without rereading the global selection. `cancel` and `close` only invalidate
matching identities and are idempotent. Host-acknowledged cancellation fences
late operations, not already accepted cache writes.

`read` returns `{history, revision, values}`. `validate` and `write` require the
same `history` hash and cache `revision`; `write` adds a bounded string-map
`values`. `history` accepts optional `beforeItemId` and returns at most 32
messages plus `hasMoreBefore`. Mutations return `{ok:true}`. These methods
never create a compaction checkpoint or rewrite a transcript. See
[context strategies](../07-plugins/20-context-strategies.md).

## 1. Goal

Define the local protocol between:

- Electron main (orchestrator)
- Rust host-core (privileged backend)
- Node pi agent sidecar (tool requester / event source consumer via host)

MVP transport decision (**D001**):

> **stdio JSON-RPC over NDJSON**

## 2. Transport

- Process: Electron main spawns Rust host-core sidecar
- Channel: child process stdin/stdout
- Framing: one JSON object per LF-delimited line (NDJSON); CRLF is accepted.
  U+2028 and U+2029 inside JSON strings are payload, never frame delimiters.
  All Node stdio readers preserve UTF-8 characters across input chunks and
  release buffered fragments/listeners on transport close. A final unterminated
  frame is accepted at EOF for compatibility.
- Invalid JSON frames produce a diagnostic containing only the byte length,
  never payload text, before being discarded. Later complete frames remain
  readable. Existing session text is not rewritten or migrated.
- Encoding: UTF-8
- Request/response: JSON-RPC 2.0 style

The control pipe is resource-isolated inside host-core. One dedicated OS
thread reads stdin and one dedicated OS thread serializes stdout; request and
tool tasks never perform Tokio stdio operations. This keeps temporary OS
thread exhaustion from turning a pipe read/write into a Tokio blocking-pool
panic. The threads retry interrupted and transient nonblocking errors while
preserving one-message-per-line framing; an unrecoverable pipe error ends the
host and is handled by the normal Electron supervision path.

### 2.1 Runtime admission and backpressure

Host-core does not create an unbounded task or subprocess for every request.
The RPC dispatcher caps active requests at **32 total**, including requests
waiting for permission, a lock, or a tool execution slot. Of these, 27 are
general slots, 4 are reserved for an exact control allowlist, and 1 is reserved
for `session.endTurn`. Control calls try a general slot first, then a reserved
control slot. `permissions.resolve`, `tools.abort`, and
`plugins.resolveExecution` unblock pending work; `session.configure`,
`settings.get`, and `providers.list` protect model selection and its local
metadata follow-ups. `session.endTurn` tries a general slot first, then its
finalization slot, so another admitted request cannot consume all capacity
needed to durably settle a turn. Bulk requests (including `tools.execute`,
`session.getContext`, and `session.get`) never borrow reserved slots. Exhausting
the applicable slots still returns JSON-RPC `-32029` / `HOST_OVERLOADED`;
request task completion, error, or cancellation returns its slot through an
owned RAII permit. Ordinary RPCs have a 135-second Host deadline. For
`tools.execute`, use the effective tool timeout plus 120 seconds for approval
and 90 seconds of grace. Bash defaults to 60 seconds of execution time. Tools
without an effective timeout have no outer deadline. Existing client limits
remain unchanged. A deadline returns `-32030` / `HOST_RPC_TIMEOUT` and releases
the RPC slot. Signal the registered invocation and allow it to finish cleanup
with its tool permit. A timeout does not prove a mutation failed and must never
trigger automatic replay. See [the deadline decision](../../adr/host-rpc-deadlines.md).

On RPC admission rejection, host-core logs the rejected method and a summary
of active requests grouped by method and, for `tools.execute`, a fixed tool
category. Each group includes its count and oldest elapsed milliseconds,
ordered oldest first. The diagnostic registry follows the permit lifetime,
including error and cancellation cleanup. It does not log arguments, command
text, session IDs, or arbitrary plugin/MCP tool names. These diagnostics do not
change admission limits, responses, timeouts, or cancellation behavior.

This is admission protection, not lock priority: all admitted handlers still
follow the existing global `AppState` lock discipline, and configuration may
wait behind a lock holder. Four simultaneous control requests can exhaust the
control reserve, and an in-flight `session.endTurn` can hold the finalization
slot. These reserves do not guarantee latency or eliminate every source of
blocking.

`tools.execute` then enters a separate bounded execution budget:

- 16 total tool executions
- 4 concurrent `Bash` processes globally, 2 per session
- 8 read/search tools globally
- 2 mutating tools globally, 1 per session
- 4 plugin tools globally
- 4 tool executions per session
- 64 queued tool executions globally

Permission prompts do not consume an execution slot. A full queue or the
unchanged 30-second admission timeout returns `HOST_OVERLOADED` in the tool
result instead of waiting indefinitely or spawning more work. The limits are
host-owned so Electron and the sidecar cannot independently over-admit the
same resources. Both admission paths acquire permits in one order: per-session
mutation (when applicable), per-session execution, global tool class, then
global total. A session queue cannot reserve class capacity while waiting for
its session; a saturated shell class cannot reserve total capacity needed by
reads in another session. `active` counts only fully admitted calls; class
counts can include partial reservations waiting for total capacity.

Queue accounting is decremented exactly once on admission, rejection, timeout,
or future/task cancellation. Partial permits are released on unsuccessful
admission, or transferred to the admitted call until its completion.
`tools.abort` accepts an optional tool name for diagnostics. Session and tool
call IDs identify the invocation. Stop interrupts permission and capacity waits
for native files, shell commands and desktop-dispatched tools and returns `TOOL_ABORTED` without starting the runner
or waiting for the admission timeout.
Cancellation is checked again before runner handoff; already-started work keeps
its existing runner-owned cancellation and cleanup. This does not introduce
global RPC cancellation, change limits, or bypass permission checks.
The runtime stops waiting for read-only file and image results on abort.
Neither the abort acknowledgment nor exec scope closure blocks a stopped read.
Revoke late scopes and report cleanup failures without leaking arguments. Mutations
and plugin or MCP calls retain their execution outcome once started.

Electron's `HostProcess` treats an explicit `HOST_OVERLOADED` response as
retryable backpressure for renderer-facing calls. It waits 50, 100, 200, and
400 ms between at most four retries, then returns the structured error to the
caller. This retry applies only to an admission rejection; transport failure,
timeout, and errors from an admitted request are never replayed.

### Request

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "method": "tools.execute",
  "params": {}
}
```

### Response

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "result": {}
}
```

### Error

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "error": {
    "code": 1003,
    "message": "PATH_OUTSIDE_WORKSPACE",
    "data": {
      "errorCode": "PATH_OUTSIDE_WORKSPACE",
      "details": {}
    }
  }
}
```

### Notification (server → client, no id)

```json
{
  "jsonrpc": "2.0",
  "method": "permissions.request",
  "params": {}
}
```

## 3. Handshake

On spawn, Electron must call:

### `app.handshake`

Params:

```ts
type HandshakeParams = {
  protocolVersion: 11
  client: "electron-main"
  clientVersion: string
  locale: string // default "en"
}
```

Result:

```ts
type HandshakeResult = {
  protocolVersion: 11
  host: "rust-host-core"
  hostVersion: string
  features: string[]
  capabilities: string[] // does not include "a2a"
}
```

Rules:

1. If protocol major version mismatches → abort boot
2. Electron should exit with actionable error if handshake fails
3. All subsequent calls require successful handshake
4. Version 4 introduced the durable notification inbox and the
   notification-bearing `session.endTurn` result.
5. Version 5 requires the host-owned `session.fork` snapshot operation; a
   version 4 host must be rejected before chat becomes interactive (ADR 0023).
6. Version 6 adds durable model-context checkpoints through
   `session.appendCompaction`; a version 5 host must be rejected before the
   runtime claims automatic context protection (ADR 0030).
7. Version 9 is the frozen ADR 0053/0054 contract: it covers the checkpoint
   Plan artifact/queue, active-turn Plan identity/CAS, explicit approval
   permission, shell catalog identity and dialect pin, streamed command output,
   and scheduled-task mode projection from `config_json`. A v7 or incompatible
   v8 host must be rejected before the UI becomes interactive.
8. Version 10 added the A2A protocol stack (ADR 0147): the host-core A2A broker,
   the `a2a.*` method domain, and the `a2a.task.event` / `a2a.push` host→client
   notifications. The `capabilities` array advertised `"a2a"`; a v9 host that
   could not advertise `a2a` was rejected before the UI became interactive.
9. Version 11 withdraws that stack (ADR 0165 / D326). The `a2a.*` methods and
   `a2a.task.event` / `a2a.push` notifications are gone. Handshake no longer
   advertises `"a2a"`. A v10 host or client is rejected before the UI becomes
   interactive, so a mixed pair cannot call a missing domain.

Protocol v11 is paired with host-core storage schema v16. Schema v12 had added
the A2A tables (`a2a_tasks`, `a2a_messages`, `a2a_artifacts`,
`a2a_push_configs`) via `migrate_v11_to_v12`; `migrate_v12_to_v13` drops those
tables, and v14 adds the plugin-session ownership sidecar and soft-delete
column. Schema v15 adds the Host-owned turn queue, and schema v16 adds the
session collaboration ledger and its turn-queue binding. A fresh database
creates neither A2A tables nor unowned plugin-session rows. The schema version is an
internal persistence invariant, not an additional JSON-RPC field; the
checkpoint architecture remains host-owned.

## 4. Method catalog (MVP)

### App
- `app.handshake`
- `app.health`
- `app.getVersion`
- `app.getOnboarding` — inline onboarding checklist state (D031)

`app.health` returns a diagnostic `toolBudget` object:

```ts
type ToolBudgetHealth = {
  active: number
  queued: number
  total: number
  shell: number
  reads: number
  mutations: number
  plugins: number
}
```

### Workspace
- `workspace.get`
- `workspace.set`
- `workspace.clear`

### Review snapshots (ADR 0043)
- `review.rollback({sessionId, snapshotId})` — verify the current post-tool
  hash, restore the session-owned previous bytes, and return one of
  `rolledBack`, `alreadyRolledBack`, `conflict`, or `unavailable`.

### Projects
- `projects.list` — returns durable project records ordered pinned-first, then
  by last-opened time; includes records materialized by session imports
- `projects.create({ path })` — upserts a durable project record without
  changing the active workspace and returns the host-generated project id
- `projects.remove({ path })` — deletes one durable project row together with
  every session attached to it, removing those sessions' transcript, scratch,
  and review files and the project's durable memory, and never touching the
  project folder on disk. Idempotent: an unknown path returns
  `{ removed: false, sessionsRemoved: 0 }`. A path that is a root of a stored
  multi-folder project group is refused so the group keeps a valid primary root,
  and the call is refused (1008 / `CONFLICT`) while any attached session has a
  running turn, so a live turn never loses the transcript it is writing.
  Projects containing a personal assistant are also refused (1008 / `CONFLICT`).
  All guards run before mutation under the host state lock. One SQLite transaction
  removes the single-root stored group (including its memory and instructions),
  owned sessions and cascades, compaction progress, project row, and project memory.
  A database error, including commit failure, rolls back all these records without
  touching files or caches. Only after commit are transcript files, scratch, review,
  and hashline state cleaned via their existing owners; scratch uses its owned
  background worker. The response remains `{ removed, sessionsRemoved }`.
- `project.memory.get({ path })` — returns the durable memory for the canonical
  project path, or an empty record when no memory has been saved
- `project.memory.set({ path, entries })` — normalizes and stores visual memory
  entries, derives readable `content`, and validates the 32 KiB limit. The
  derived value is injected into that project's next runtime context as
  user-provided context. `{ path, content }` remains supported for legacy
  callers and returns a memory record without structured entries.
- `project.groups.list` — returns one host-owned logical group per named
  project. Existing path-only records are compatibility `legacy` groups.
- `project.group.create({ name, folders })` — validates the display name and
  local directories, stores the ordered roots, and returns the new group
  without changing the active workspace. A non-legacy root cannot belong to a
  second group.
- `project.group.rename({ groupId, name })` — persists the group display name.
- `project.group.update({ groupId, name, folders })` — edits the group name and
  ordered roots. The primary root must remain first; duplicate roots are
  removed, roots owned by another non-legacy group are rejected, and a root
  with existing chats cannot be detached. Removed roots are retained as
  suppressed historical paths rather than reappearing as standalone legacy
  groups.
- `project.group.memory.get/set({ groupId, entries })` — reads or normalizes
  shared group memory using the existing 32 KiB entry limit.
- `project.group.instructions.get/set({ groupId, content })` — reads or stores
  shared group instructions using a bounded host-owned value.
- `project.group.context({ path })` — resolves the group containing a primary or
  member root and returns its shared instructions and memory for runtime launch.
  Legacy groups return no group context so the path-scoped compatibility APIs
  remain authoritative. Builtin tools default to the primary root; absolute
  paths under registered additional roots use the same canonical containment
  resolver and never become arbitrary external access.

### Secrets
- `secrets.set`
- `secrets.delete`
- `secrets.has`
- `secrets.getForRuntime` — main/host only, never reachable from the renderer
- // never `secrets.get` to renderer logs

A provider row has two independent refs — `secret:provider:<id>:api_key` and
`secret:provider:<id>:oauth` (D237/D240). The generic methods above serve both, so a
vendor-account credential needed no new host method. `ProviderPublic` therefore
reports `hasSecret` (true for **either** credential), `hasOauth`, and the
non-secret `oauthAccountLabel`; `providers.create` / `providers.update` accept
`oauthAccountLabel` and optional `headers` (stored in `config_json.headers`,
cleared with `{}`), and `providers.delete` clears both refs for
exactly one row. Login orchestration and token refresh stay in Electron main
and never reach this protocol — see [14-secrets-storage](14-secrets-storage.md)
§10. An OAuth row's headers are edited after the account exists and apply
to later refresh and inference; the vendor picker does not collect them.

### Settings
- `settings.get`
- `settings.set` — optional `networkProxy` (`system` / `direct` / `custom`).
  Custom requires an `http`/`https`/`socks5` URL. host-core uses the stored
  value for marketplace `curl --proxy` and does not put it on process env.

### Sessions
- `session.list` — returns summaries with host-authoritative `messageCount`
  alongside the existing session metadata
- `session.create` — accepts optional `thinkingLevel` and optional
  `inheritPermissionFromSessionId`; when present, the host copies the existing
  session's persisted permission mode atomically, while omission preserves the
  existing `inherit` default. Missing/null thinking level defaults to `off`.
- `session.fork` — accepts `sessionId`, an optional caller-provided display
  `title`, and optional `throughMessageId`; creates
  one independent session from the source's current active canonical
  transcript, truncated inclusively at the selected message when supplied.
  The child inherits project/provider/model/mode/thinking and
  permission configuration, receives new message/tool-call ids, and starts
  without turns, revisions, notifications, artifacts, grants, or scratch data.
  Missing sources return `NOT_FOUND`. Ordinary Fork/Edit rejects active sources
  with `AGENT_BUSY`; Electron normalizes the host's persisted `CONFLICT`
  fallback to that IPC error. SideAsk with an explicit source-message anchor
  may snapshot a fully completed earlier turn while a later turn runs. The
  host expands that anchor through the completed turn's final canonical record
  and rejects every anchor in the running turn, including persisted assistant
  fragments. The copied prefix and remapped checkpoints are independent: later
  source messages never synchronize into the child. An unknown source or
  `throughMessageId` returns `NOT_FOUND`. No new RPC fields are required.
- `session.getContext` — `{ id }` returns `{ session }` (or `null`) for read-only
  model-context reconstruction. It reads the newest complete checkpoint and the
  full-content transcript suffix from the request containing its boundary. With
  no checkpoint or a missing boundary it falls back to full message restoration,
  never a truncated renderer page; older heavy checkpoint payloads are skipped.
  Reject restores over 256 MiB with LIMIT_EXCEEDED before materializing
  messages. Count the full physical message suffix and the newest selected
  checkpoint once. Exclude intervening archived checkpoint bodies skipped by
  the indexed reader, even within a single long request. The runtime must
  propagate overflow rather than start empty.
  It does not construct an Agent, run tools, request a model, or mutate history.
  Desktop cold status estimation shares the runtime restoration/token estimator;
  concurrent reads are deduplicated and live status/session changes take precedence.
  Optional `usageOnly: true` returns only `{ contextTokens }` (or `null` when no
  positive usage exists), aggregating parent usage after the newest checkpoint
  in Rust without transferring transcript bodies to the Electron main process.
- `session.get` — `summaryOnly: true` returns the SQLite session metadata in
  `{ session }` without opening or indexing transcript/checkpoint files. A missing
  session returns `null`. This boolean option cannot be combined with transcript
  window or content options; `false` retains the normal read behavior.
  Optional boolean `includeCompactionId` requires `summaryOnly: true`. When
  enabled, consult the transcript layout and add only `compaction: { id }`
  for the newest indexed checkpoint, omitting the field if absent. This
  may index a cold transcript but returns no messages or checkpoint bodies.
  Manual compaction compares this ID before dispatch and after a timeout;
  only a different, nonempty ID on an existing session indicates recovery.
  Renderer windows cache lightweight historical compaction marks (summary,
  boundary, generation, strategy and fallback metadata) in the transcript layout.
  Only the newest valid checkpoint is read in full per page; extending a page
  to a user-turn boundary reads messages only. Initial layout construction still
  scans the file, skipping heavy historical checkpoint payloads without
  materializing them. Unwindowed reads retain complete checkpoint semantics.
  The optional renderer read window is defined as follows:
  `messageBefore` is the exclusive zero-based end offset, `messageLimit` is
  the positive page size, and `contentLimit` is the positive character budget
  for the derived display projection. The response includes
  `messageStart` and `hasMoreBefore` when a window is requested. Omitting all
  three options returns the complete lossless UI projection for sidecar and
  mutation callers. Window offsets are physical transcript message-line
  positions, clamped against the cached transcript layout rather than the
  deduplicated session index counter, and a window is served by seeking to its
  first selected line instead of scanning the history before it.
  Alternatively, `conversationLimit` (integer `1..50`) selects complete
  conversations and excludes `messageLimit`/`messageAround`. Boundaries retain
  host `turn_id` ownership and exclude steering/nested user messages; leading
  system/import records belong to the first conversation. The newest in-progress
  conversation includes all currently persisted records, without waiting for completion.
  Desktop conversation pages may set `foldedToolDetails: true` together with
  `conversationLimit` and `toolContentLimit`. Text-only Bash, Read, ReadContext,
  and Grep results carry row metadata and counters. A row with omitted output
  sets `displayTruncated` and expands through `session.getMessage`. Tool results
  with inline media keep their ordinary display projection.

  Optional UI-only `historyByteBudget` and `historyRecordBudget` require
  `conversationLimit` and cannot combine with `summaryOnly: true`, `messageLimit`,
  or `messageAround`. Each must be a positive unsigned 64-bit JSON integer;
  zero, negative, fractional, null, nonnumeric, and out-of-range values return
  `INVALID_PARAMS` (1002). Large valid budgets are compared without allocating
  from or adding to them. Budgeted pages cap `conversationLimit` at ten;
  unbudgeted conversation reads retain their existing `1..50` behavior.
  Ordinary UI reads request `conversationLimit: 10` without either history budget,
  retaining `contentLimit: 65536` and `toolContentLimit: 4096` display previews.
  For callers explicitly supplying budgets, the host selects the newest contiguous
  complete conversations before decoding, using cached physical offsets and request
  boundaries. It stops before adding an older conversation that would exceed
  either supplied budget, never skips a conversation, and always includes at
  least one complete conversation when the requested range is nonempty, even
  when that conversation alone exceeds both budgets. The record budget counts
  physical message lines before last-write deduplication. The byte budget counts
  the source offset span (conservatively including intervening/trailing
  compaction lines), not serialized response bytes, retained memory, or a hard
  response-size ceiling. Checkpoint previews/newest full checkpoint behavior and
  the `contentLimit` tool/text projection remain unchanged. Physical
  `messageStart`/`messageEnd` and `hasMoreBefore`/`hasMoreAfter` semantics do not
  change; use the returned start for the next older page. Omitting budgets
  preserves existing reads; model `session.getContext`/restoration never uses
  these UI budgets.
  Optional `toolContentLimit` independently overrides `contentLimit` for
  `role: "tool"` rows (including `navigationParent`); other roles continue to use
  `contentLimit`. It accepts positive unsigned JSON integers, clamps at 262144
  characters like `contentLimit`, and rejects invalid/zero values with
  `INVALID_PARAMS` (1002). It cannot combine with `summaryOnly: true`.
  The desktop uses `toolContentLimit: 4096` and `contentLimit: 65536`.
  The cap applies to canonical text/thinking blocks and structured tool
  arguments/results before UI projection, not just the top-level `content`.
  Tool previews reserve a bounded projection of delegation identity, status,
  start/end times, counters and failure fields before clipping report text.
  This covers both the original Task summary and lifecycle `delegations[]` /
  `stopped[]` rosters. Reloading a long report must not turn a settled child
  back into a running topology card or restart its timer. Report bodies remain
  subject to the display budget and are fetched through `session.getMessage`.
  `UiMessage.displayTruncated: true` identifies actual display clipping
  (including structured values); false is omitted and defaults to false on
  input. It is display-only, never written into transcript metadata or used in
  model reconstruction. No-limit reads and message detail remain lossless and
  omit the marker; supplying a budget alone does not truncate message content.
  Optional `messageAround` centers that window on a stable message ID resolved
  against the canonical file, requires `messageLimit`, and excludes
  `messageBefore`. Missing IDs return no session. The focused user/assistant
  message retains its complete text; neighboring text and tool fields stay
  capped. Bounded reads also return exclusive physical `messageEnd` and
  `hasMoreAfter` to support contiguous forward pages (ADR session-content-search).
  When the selected message has `parentToolCallId`, optional `navigationParent`
  contains the latest matching Task tool-call projection from the same canonical
  transcript. It is capped separately and does not widen the window or alter its
  cursors. Ordinary and uncapped reads omit this navigation-only field.
- `session.getMessage` — `{ id, messageId }` returns `{ message: UiMessage | null }`
  with complete canonical display content for exactly one message in the given
  live session. Both parameters must be nonempty strings; unsafe native session
  paths are rejected with `INVALID_PARAMS` (1002). Missing/deleted sessions,
  unknown message IDs, and IDs belonging only to another session return null.
  It uses the transcript layout's physical offsets and reverse identity lookup
  to preserve last-write-wins for duplicate physical records, then decodes only
  the selected message in full. No checkpoint payloads/model restoration,
  Agent construction, or history mutation occur. Tool disclosure may cache this
  response locally; it does not replace the model context or paginated history.
- `session.delete`
- `session.assistant.is({ sessionId })` — read-only trusted desktop identity lookup,
  returning `{ isAssistant: boolean }` from Host-owned `assistant_session_identities`.
  `sessionId` must be a nonempty string of at most 200 UTF-8 bytes, with no surrounding
  whitespace or control characters; malformed input is `INVALID_PARAMS`. Ordinary,
  unknown and retired IDs return false; database failures return `INTERNAL`, never
  false. Retirement removes the identity atomically and prevents legacy reimport
  or registration. The lookup does not read transcripts, controller/task/restart
  files, register identities, or trigger recovery. Desktop launch and reverse-RPC
  classification use only this lookup and propagate failures (including invalid
  responses); they never fall back to ordinary executor privileges.
  Registration remains in assistant creation/reopen paths. Host imports legacy
  controller identities once and atomically persists a migration-complete marker.
  Completed profiles never consult controller/task/restart files for identity or
  startup, even when those files later become corrupt or unreadable. A first,
  unfinished legacy migration still fails closed on unreadable or invalid identity
  data; table existence alone is not proof of migration completion. This endpoint
  does not guess identities or bypass failed authoritative initialization. Actual
  task APIs and scheduler retain corruption errors and never reset or rewrite bad
  files. Ordinary chat classification and registered assistant restrictions remain
  independent of local scheduling state after successful initialization.
- `session.getScratchPath` — the session's scratch directory (D114), created
  on demand
- `session.rename({ id, title })` trims and validates the title at the host
  boundary. It accepts 1–80 Unicode code points and returns `{ ok: boolean }`;
  blank or overlong titles are `INVALID_PARAMS`. A successful rename changes
  only session metadata and does not update `updated_at`, transcript content,
  message count, or historical notification title snapshots.
- `session.configure` — atomically persists `mode`, `providerId`, `modelId`,
  and optional `thinkingLevel` (`off|minimal|low|medium|high|xhigh|max|omit`)
  for the next pi turn; omitting/null
  `thinkingLevel` preserves the current value; invalid modes or levels return
  `INVALID_PARAMS`; mode is `plan | goal | agent` and changing any session
  configuration is allowed only while idle and without a pending/queued/running
  Plan or Goal record
- `session.moveProject({ sessionId, projectPath })` moves an idle session to a
  project and returns `{ session }` carrying the canonical project path. It
  upserts the project row and updates only `sessions.project_id` and
  `updated_at`; transcript, revisions, artifacts, notifications, and scratch
  data stay with the session. Blank ids or paths are `INVALID_PARAMS`, an
  unknown session is `NOT_FOUND`, and a session with a running turn is
  `CONFLICT` so a live agent never switches instruction roots mid-turn.
  Additive RPC; no protocol version bump.
- `session.appendMessage`
- `session.saveInflightMessage` — Electron-main-only checkpoint of the
  assistant reply currently streaming, including the finished `message_end`
  snapshot: `{ sessionId, turnId?, message }`
  atomically replaces `sessions/<id>.inflight.json` (D299, D327, spec 04 §2.1).
  Returns `{ ok, saved }`; `saved` is false for a message without visible text
  or for an id that is already indexed (the final row landed first), and in the
  latter case any leftover checkpoint is removed. Non-assistant roles are
  `INVALID_PARAMS`-class failures. A `completed`/`error` `session.endTurn`
  deletes the file only when that id is already indexed.
- `session.recoverInflightMessages` — Electron-main-only post-drain sweep
  (D327). Promotes leftover checkpoints whose final row never landed,
  including `completed` turns as `complete`. Boot recovery skips completed
  leftovers so the outbox can append first. Returns `{ ok, count }`.
- `session.appendCompaction` — sidecar-only append of the newest typed
  model-context checkpoint. It requires non-empty checkpoint/summary/boundary
  ids and non-negative `tokensBefore`; it does not insert a message/search row
  or change the visible transcript projection
- `session.replaceMessages` — atomic transcript rewrite (temp-file rename +
  one index transaction, D119) used by unanswered
  renderer smart-stop undo; it preserves the
  newest checkpoint only while both its boundary and optional first-kept id
  remain valid in the rewritten prefix, and it carries each surviving message's
  owning `turn_id` across the rewrite. It is only safe from a caller that owns
  the whole transcript for the duration of the call: any rewrite from a snapshot
  taken outside the RPC lock can delete a message appended in between.
  Regenerating and retrying use `session.truncateFrom` instead so the kept
  prefix never crosses the JSON-RPC pipe (ADR 0216)
- `session.deleteMessage` — `{ sessionId, messageId }` deletes the named message
  under the host state lock. A user root also removes the following non-user
  messages up to the next user root; later rounds are retained. Returns only
  `{ ok, deletedCount }`. Unknown identities are `NOT_FOUND`; running turns are
  `CONFLICT`. Received collaboration rows can be removed from the target
  transcript; their delivery ledger, source session and callbacks are unchanged.
  No transcript array crosses
  the pipe. Desktop invokes it through `asterdesk/session/deleteMessage` after
  acquiring the session operation lock and draining pending appends, then drops
  the live runtime context and refreshes the latest ten conversation rounds.
- `session.truncateFrom` — host-owned suffix cut for regenerate / retry /
  edit-resend: `{ sessionId, fromMessageId?, truncateBefore? }`. Identity
  wins; an unknown `fromMessageId` is `NOT_FOUND`. Under the state lock it
  aborts a leftover running turn, archives the discarded regenerate tail
  (refreshing the stamped variant, or minting an inactive one), rewrites the
  kept prefix, and drops the in-flight checkpoint. Returns
  `{ ok, keptCount, discardedCount, abortedTurnId, revision }` where `revision`
  is the pager stamp for the upcoming user prompt, or null when the discarded
  tail has no user root. No transcript snapshot is in the request or the
  result. A received collaboration root may also be edited this way: the original
  receipt stays in the archived branch and the replacement is a fresh human
  prompt, without the agent's provenance. Additive on protocol v11 (ADR 0216)

- `session.saveRevision` — archive a regenerate branch under
  `(sessionId, rootUserId)`. With `revisionIndex`, refresh that existing
  variant's payload in place (the branch grew since it was archived) instead
  of minting a new index; the DB row keeps its identity and active flag and
  only `message_count` changes
- `session.saveActiveRevision` — archive the branch of the newest
  revision-bearing user root as its active revision and stamp that root's pager
  metadata, all under the RPC lock. The stamp rewrites one transcript line
  instead of the file, so a concurrent `session.appendMessage` survives.
  Returns `{ saved: null }` when the session owns no regenerate history.
  An already-archived active variant is refreshed, not skipped.
  Turn-completion callers use this instead of
  `session.get` + `session.replaceMessages`
- `session.listRevisions` — list linear variants for a root user family
- `session.activateRevision` — replace live transcript with `prefix + branch`
  and stamp root pager metadata. Before the switch it re-archives the live
  branch of that family from the durable transcript (refreshing the variant
  the live root's `activeRevision` stamp names, or storing a stamped but
  never-archived branch as its own variant), so nothing appended since the
  last archive is lost. When the family is present in the durable transcript,
  the prefix in front of the restored branch is taken from there rather than
  from the caller. Surviving messages keep their owning `turn_id`.
  With `expectedRootMessageId`, the Host requires an idle session and a
  matching live user row in this family, ignores any client prefix and
  returns only `{ ok: true }`. The renderer then reloads a bounded page.
  Omitting the field retains the legacy response.
- `session.beginTurn({ sessionId, providerId?, modelId?, sessionMessageId? })` —
  starts one durable turn. When `sessionMessageId` is present, host-core
  atomically verifies that the queued collaboration delivery targets this
  session, rechecks its permission ceiling, claims the delivery, and binds the
  new turn to its message id. A collaboration turn cannot be started from
  caller-supplied replacement text.
- `session.queuePush` / `session.queueList` / `session.queueRemove` /
  `session.queuePrioritize` / `session.queueReorder` — the Host-owned turn queue
  (D386 / ADR 0213 / ADR 0265, schema v18); push is idempotent per principal and
  key, bounded at eight entries per session. `queuePrioritize` appends an entry
  to the end of its session's priority block (`priority = MAX + 1`) and refuses
  an already promoted entry with `CONFLICT`; `queueReorder` swaps one
  non-promoted entry with its adjacent non-promoted neighbour and reports
  `{ moved }`. Listing and delivery order is `priority ASC` for promoted entries
  followed by `position ASC` for the rest
- `session.endTurn` — atomically moves a running turn to its terminal state and
  conditionally returns the newly created notification for `completed`/`error`;
  returns no notification when `createNotification=false`, for `aborted`, or
  for an already-terminal turn. It also settles the session's in-flight reply
  checkpoint (D299): `completed`/`error` remove it; `recoverInflight: true`
  (sent when the sidecar is gone and no final row can follow) promotes a
  checkpoint whose final row never landed into the transcript as an `aborted`
  assistant message and returns it as `recovered`; a plain `aborted` (user
  Stop) leaves the checkpoint for the arriving final row to supersede
- `session.import` — atomically imports one converted session; a non-empty
  project path is normalized and upserted into `projects` before the session
  references it; returns `{ imported, skipped }`
- `session.create` accepts optional `defaultTitle: boolean`. Omitted titles or
  marked localized placeholders on new local sessions can receive automatic
  titles; explicit names are protected. `session.rename` always marks a manual
  choice, even if the text is unchanged.
- `session.deriveTitle` and `session.applyGeneratedTitle` take
  `{ id, title, expectedTitle }` and return `{ ok }`. Only default-source
  titles matching the exact expectation can change. Derivation requires a
  placeholder and retains eligibility; generation consumes it.
- `plugin.session.autoTitleContext` and `plugin.session.setAutoTitle` are
  separate from the history scopes below. Main supplies `pluginId`, `sessionId`
  and a required nullable `projectPath` after checking `session.autoTitle`.
  Host-core verifies the binding and returns the [bounded context](../07-plugins/03-plugin-api.md#automatic-session-titles)
  or null. Writes also take `expectedTitle` and `title`, recheck eligibility
  atomically and return `{ updated }` without touching activity order.

Host-only artifact RPCs require a visible local `sessionId`. Electron verifies
selection, activation and grants before dispatch and rechecks before returning.
`sessionArtifacts.list` accepts optional `recentTurns`, `limit`, `beforeRevision`.
`sessionArtifacts.preview`, `.name`, `.target` and `.saveCopy` take `versionId`;
only `.saveCopy` accepts `destination`, an absolute native-picker result.
`.name` and `.target` are internal steps, not path APIs exposed to plugins.
`sessionArtifacts.changed` sends `{ sessionId, revision }` after commit.
See [plugin results](../07-plugins/03-plugin-api.md#session-artifacts).

`tools.execute` can register an authorized file with `Read` and `present: true`
instead of returning its text. Ordinary reads are unchanged. Capturing shell
executions receive `PI_OUTPUT_DIR` distinct from `PI_SCRATCH_DIR`. Only place
requested deliverables there, not inputs, drafts or credentials.

Plugin session methods are additive to protocol v11. Electron main supplies
`pluginId` and derives `scope` from grants, not plugin arguments. Host-core
accepts `own` (default) or `all`, rejects other values with `INVALID_PARAMS`,
and never widens scope. Only the [matching explicit grant](../07-plugins/03-plugin-api.md#session-history-and-edits)
with global activation permits `all`. Imports still require declared sources.

- `plugin.session.import` — import one host-owned session with an idempotency
  key `(pluginId, source, externalId)`; the host generates ids and binds to a
  project only when the caller supplies an existing `projectId` created by
  `projects.create`; the historical `projectPath` remains metadata
- `plugin.session.importBatch` — bounded `skip` or all-or-nothing `fail` batch
- `plugin.session.list` / `plugin.session.get` / `plugin.session.listMessages` —
  read the caller's live imports (`own`) or eligible desktop and plugin-imported
  sessions across projects (`all`); private, assistant and native CLI sessions
  are out of scope
- `plugin.session.rename` — rename a live session in scope
- `plugin.session.delete` — `trash` hides and retains the transcript; `purge`
  removes it and permits re-import
- `plugin.session.appendMessage`, `plugin.session.replaceMessages`,
  `plugin.session.deleteMessage` and `plugin.session.truncateFrom` require `all`.
  Refuse active or settling turns even for append; transcript edits and session
  deletion also require settled persistence.
- `plugin.usage.listTurns` — keyset page of completed-turn facts (identifiers
  and token counters, never a message body) for non-deleted sessions. Gated
  in Electron main by `usage.read`. Additive; no protocol version bump.
- Successful plugin session mutations cause Electron main to emit one
  `sessionsChanged` renderer event with an optional `sessionId` for targeted
  refresh. Plugins do not emit this UI synchronization event.

Host-internal session collaboration methods are additive to protocol v11.
Electron main checks the plugin permission and active Agent tool invocation
for plugin requests. The desktop assistant controller uses its reserved
principal and a user-confirmed task grant for managed work. Neither path
exposes these methods directly to the renderer or general MCP clients.

- `session.collaboration.links` — read-only desktop projection. Accept only
  `{ sessionIds: string[] }` with at most 500 child IDs (1–256 code points,
  trimmed, no control characters). Return `{ links: [{ sessionId,
  creatorSessionId }] }` for available, non-deleted local endpoints. The
  creator need not be in the batch. Empty input returns an empty array under
  `links`. No recent-activity cutoff, messages, task details or plugin RPC.

- `session.collaboration.spawn` — create a bounded Agent worker session that
  inherits the source project's, thinking, and permission configuration, create
  its first `task` delivery, and return the real target `sessionId` plus the
  message record. Worker creation is limited per parent and plugin; a worker
  cannot create another worker.
- `session.collaboration.send` — enqueue a `task` or `message` delivery to an
  existing Agent session. The host binds `sourceSessionId` and `sourceTurnId`
  to the current plugin tool invocation, enforces idempotency, a target inbox
  bound, the source permission ceiling, and a bounded autonomous hop count.
- `session.collaboration.message` — read one durable delivery by message id for
  Electron's dispatch and provenance paths.
- `session.collaboration.status` / `session.collaboration.result` — return a
  bounded status/result projection without loading a complete worker
  transcript. `result` may select a delivery by `messageId` or `turnId`.
- `session.collaboration.pending` — list queued completion callbacks for the
  Electron drain; `fail` records a dispatch failure and creates the requested
  failure callback once; `settle` derives the result from the persisted turn
  and creates at most one completion callback.
- `session.collaboration.taskGrant.ownsReceipt` — check a grant and message
  ID, optionally restricting the match to one `idempotencyKey`.
- `session.collaboration.taskGrant.lookupDelivery` — read the desktop grant's
  exact delivery by `grantId`, `pluginId`, `sourceSessionId` and `idempotencyKey`,
  even after revocation. The response contains `receipt` with `sessionId` and
  `messageId`, or `null` if no delivery exists. A mismatched owner or missing
  linked message raises an error. Lookup never creates or starts work.
- `session.collaboration.cancel` — cancel queued deliveries and return the
  exact `runningTurnIds` for Electron main to interrupt. The acknowledgement
  alone does not establish that a running turn stopped. Verify the delivery's
  terminal status before confirming cancellation. Retain the session and history.

The ledger is durable across a host restart. A queued entry with its
`turn_queue.session_message_id` remains held for a new Agent Host controller;
an unclaimed or running delivery is marked `interrupted` by the startup fence
and is never replayed automatically. Transcript provenance is host-derived and
cannot be forged or removed by `session.appendMessage` or transcript
replacement. Steering (`UiMessage.steering`) into a claimed delivery turn is
additional human input in that session: it does not receive the delivery
origin, and a client-supplied `session_message` is stripped (D597).

The host rejects unknown roles, non-RFC3339 or non-monotonic timestamps, and
oversized/deep payloads. Tool values are sanitized for host-reserved keys. The
per-plugin rolling limits are 10 single imports, 5 batch imports, and 20
session deletes per 60 seconds. The four message edits share a separate
60-call budget per plugin per 60 seconds.

### Stats

- `stats.getTokenUsageHistory` — roll up completed `turns` token columns and
  `usage_json` cache/reasoning fields into local-calendar `day` / `week` /
  `month` buckets. Additive RPC; no protocol version bump. Default range is
  bounded (53 weeks / 52 weeks / 24 months). `week` uses ISO week year.
  Empty buckets in range are returned as zero rows so a calendar consumer sees a
  complete window. `session.endTurn.usage` is the durable turn total: parent
  assistant messages plus settled subagent usage, not a rewrite of
  `message.usage`. The user-facing dashboard is plugin `pi.token-insights`
  (D335 / ADR 0173), not a Settings destination.

### Plan and Goal state and approvals

Both contract kinds share these methods; the optional `kind`
(`plan | goal`, default `plan` so a pre-D198 sidecar still works) selects which
contract is being negotiated.

- `plans.enter` — accepts only the active Agent turn's `sessionId`, `turnId`,
  and `toolCallId` plus the `kind`; host-core performs the mode transition to
  that kind's mode with a compare-and-swap update and emits `plans.changed`
  carrying the `kind`. An unrecognized `kind` fails with `INVALID_PARAMS`
- `plans.submit` — writes the host-owned artifact under the kind's directory and
  persists its `kind`; Plan and non-Auto Goal create a pending proposal, while an
  Auto Goal is approved and queued atomically
- `plans.pending` — returns pending approval rows in `plans`, the latest durable
  proposal in the separate `checkpoint` field, the session planning state, and
  the `kind` of the contract being negotiated; renderer reload does not extend
  the absolute deadline or turn the checkpoint into an actionable approval
- `plans.resolve` — validates one matching approve/reject response and, for
  approval, commits the selected permission mode and `execution_state = queued`
- `plans.queuedExecutions` / `plans.claimExecution` /
  `plans.finishExecution` — consume and transition execution fields on the
  same approval row; the claimed execution reports its `kind` so the sidecar can
  select the matching execution instruction
- `plans.abort` — interrupts the current draft, pending approval or execution,
  retains task ownership, and returns an interrupted active draft to Agent mode.
  It never replays or changes an approved session back to its contract mode.
- `plans.resumeTask` / `plans.cancelTask` — accept `{ sessionId, taskId, version }`
  and return `{ ok, taskSlot, execution? }`. They require a matching unreleased
  task/version and idle parent session. Resume is valid only for an interrupted
  task. Approved interrupted work gets fresh proposal/execution IDs after artifact
  and current-permission validation; unapproved work returns to its planning
  kind without executing. Cancel releases ownership and returns to Agent without
  stopping background delegates.

`plans.pending` with a session ID and every `plans.changed` notification include
`taskSlot`, an ownership projection independent of the approval or execution
attempt; null explicitly clears it. The five phases are `planning`,
`awaiting_approval`, `queued`, `running`, and `interrupted`. Completion and
explicit cancellation release the slot. Stop, failure, expiry and restart retain
it. A second Plan/Goal cannot replace an unreleased task, including when the
session has switched to Agent for ordinary conversation. Old execution callbacks
cannot mutate a newer task/attempt. Existing approval identities, permission
checks, expert admission and Goal completion audits still apply.

On startup a draft can retain its original Plan/Goal mode while the task is
interrupted. The user may switch to Agent chat without losing that task. Only
Resume can restore the interrupted slot to planning. `plans.changed.state`
reports the session's planning state, not the slot phase.

Task errors use `TASK_SLOT_OCCUPIED`, `TASK_SLOT_NOT_FOUND`, `TASK_SLOT_STALE`,
`TASK_SLOT_BUSY`, `TASK_SLOT_NOT_INTERRUPTED`, and `TASK_SLOT_PERMISSION_CHANGED`
for their corresponding ownership, concurrency, phase and permission failures.

### Scheduled tasks

- `scheduled.list` / `scheduled.create` / `scheduled.update` /
  `scheduled.delete`
- `scheduled.import` — imports task records and normalizes their persisted mode
- `scheduled.run` / `scheduled.finishRun` / `scheduled.listRuns`

The wire `ScheduledTask.mode` is a normalized projection of the durable
`config_json.mode`; create, update, and import map legacy `chat` to `plan` and
default missing values to `agent`. `scheduled.run` reads the selected task's
persisted mode; a `plan` or `goal` task fails with
`PLAN_REQUIRES_INTERACTIVE_SESSION` before creating a session or run. It never
uses `settings.defaultMode` as the task mode.

Canonical thinking levels at the host boundary are:

```text
off | minimal | low | medium | high | xhigh | max
```

Session summaries/details always return `thinkingLevel`. Assistant messages
may return `thinking`; host storage maps it to a canonical content block rather
than appending it to answer `content`.

### Tools
- `tools.list`
- `tools.execute`
- `tools.abort`
- `tools.output` notifications for ordered `stdout`/`stderr` chunks

### Shells
- `commandShells.list`
- `settings.set` with a partial settings object; omitted fields are preserved,
  and a changed effective `defaultCommandShell` is accepted only when every
  session has no active turn and no pending/queued/running Plan/Goal work

Tool execution starts only after admission. Shell spawn retries transient
resource exhaustion (`EAGAIN` / `WouldBlock`) with bounded backoff, never
retries a command after it has started, and reaps timed-out children before
releasing the execution slot.

`session.appendMessage` is idempotent by message id. An id already indexed in
another session is remapped to `{sessionId}:{id}` before the JSONL write, and
a later replay of the original id is a no-op (D444). Electron main may keep
message appends in its application-owned outbox while host-core is restarting;
the outbox flushes in order after a successful handshake and treats
`UNIQUE constraint failed: messages.id` as an ack rather than pausing the
queue. A `PERMISSION_DENIED:` append is dropped the same way so a poison head
cannot stall the FIFO (D597). A missing sessions row is restored from the live JSONL (or created as a
stub under the same id when the file is gone) so a queued outbox can drain
(D318). `session.delete` drops that session's outbox entries. In-flight
checkpoints never go through the outbox: a checkpoint is only meaningful
against a live host, and replaying one after the final row would be wrong.

### Permissions

`tools.execute` accepts `toolName: "ViewImage"` with `args: { path: string }`
in Agent mode. After the existing permission and read-admission gates, success
returns `content: { path, mimeType, size, data }`: canonical absolute path,
supported image MIME type, byte length (at most 16 MiB), and base64 bytes.
Failure uses the existing `ok: false`, `isError`, `errorCode` and text error
content fields, never image data. `tools.abort` cancels pending image permission
and admission waits and suppresses a late read result. Application attachment
references use `attachments/<relative path>`; no caller-supplied allowed-root
or permission-mode field grants access. Protocol version remains unchanged.

- `permissions.evaluate`
- `permissions.resolve`
- `permissions.pending` (D374: open requests as Host state)
- `permissions.listSessionGrants`
- `permissions.clearSessionGrants`

### Plugins
- `plugins.list`
- `plugins.loadDev` — registration accepts `grantedPermissions` from the same
  approval used by the development runtime. Manifest-only registration cannot
  grant full history, cross-session edits, deletes, `session.autoTitle` or `projects.read`.
- `plugins.installFromPath` / `plugins.installFromPackage` — `reviewOnly: true`
  reads `{ review: { id, version, permissions, shasum? } }` without installing.
  After explicit review, high-risk session grants and `projects.read` require
  `grantedPermissions`,
  `expectedPluginId`, `expectedVersion` and, for `.piplug`, `expectedShasum`
  matching the reviewed archive. Reject mismatches before replacement.
- `plugins.enable`
- `plugins.disable`
- `plugins.uninstall`
- `plugins.getPermissions`
- `plugins.grantPermissions` / `plugins.revokePermissions` — change the
  granted set; the runtime enforces the intersection of declared and granted
- `plugins.setAutoUpdate`
- `plugins.setScope` — activation scope (ADR 0056)
- `plugins.resolveExecution` — resolve which plugin tools/skills/MCP servers
  are active for a session's project before a turn starts

### Marketplace
- `market.refresh` — fetch and cache the catalog from the configured URL
- `market.search` / `market.getDetail`
- `market.install` — download, verify (`PLUGIN_INTEGRITY`,
  `PLUGIN_MARKET_*`), and install one catalog release
- `market.checkUpdates` / `market.applyUpdates`

### Providers and models
- `providers.list` / `providers.get` / `providers.create` /
  `providers.update` / `providers.delete`
- a plugin-owned row (`ownerPluginId`) is refreshed from its manifest on every
  load. `providers.update` accepts user `models` / `defaultModelId` selection
  only when the current declaration is discovery-only (`models: []`); all other
  plugin fields remain immutable and static declarations remain read-only.
  Other configuration updates and every `providers.delete` fail with
  `PROVIDER_OWNED_BY_PLUGIN`. Same-endpoint/style refresh preserves explicit
  discovery-only selection; endpoint/style changes clear discovered cache and
  that selection. Static declarations remain authoritative (ADR 0259; provider
  config schema §2)
- `providers.setSecret({ id, secretValue })` — stores or clears one provider's
  API key (`secret:provider:<id>:api_key` and the row's `secret_ref`). It is the
  credential write a plugin-owned row accepts: only the credential requested by
  the declaration changes, never a field the manifest owns. An empty or omitted `secretValue`
  deletes the stored key. Returns `{ provider }`, or `null` for an unknown id
- `providers.getSecret` — main/host only, never reachable from the renderer
- `providers.listModels` / `providers.cacheModels` — discovered model rows
  and their host-side cache (ADR 0027 / ADR 0134)
- `providers.testConnection`

### Agent capabilities (skills, subagents, MCP servers)
- `skills.list` / `skills.active` / `skills.read` / `skills.create` /
  `skills.update` / `skills.remove` / `skills.import` /
  `skills.setEnabled` / `skills.setScope` / `skills.transfer` — user skill
  documents (`SKILL_INVALID` on validation failure)
- `agents.list` / `agents.active` / `agents.read` / `agents.create` /
  `agents.update` / `agents.remove` / `agents.setEnabled` /
  `agents.setScope` — user subagent documents (`SUBAGENT_INVALID`)
- `mcp.list` / `mcp.active` / `mcp.upsert` / `mcp.remove` /
  `mcp.setEnabled` / `mcp.setScope` / `mcp.transfer` — user MCP server
  definitions (`MCP_INVALID`)

`skills.transfer` and `mcp.transfer` take `{ id, from, to }`, each end a
`{ level, projectPath? }` target (`projectPath` is required for the project
level), and return `{ skill }` / `{ server }` for the document where it landed.
A transfer moves the document between the two levels rather than copying it, so
the source level stops listing the entry. A destination that already owns the
same id gives the arriving document a `-2`/`-3` id suffix; one that owns the
same display name / label, compared case-insensitively, gives it a matching
` (2)`/` (3)` display suffix. The existing entry stays untouched. Enablement
travels with the document: the source level drops every state entry for the old
id, including its project overrides, and the destination stores the value the
source was showing (a project target keeps that project's state, a global
target the global default). Naming the source's own directory as the
destination is a no-op.

`*.active` returns the entries that apply to the given project after
activation-scope filtering (`CAPABILITY_INVALID` for an unknown scope).

### Search, artifacts, keyboard
- `search.query` — legacy indexed-message hits; existing response and limit remain compatible
- `search.sessions({ query, offset? }) -> { hits, nextOffset }` — global session
  discovery with title/project metadata and indexed user/assistant text. Trimmed
  literal queries have a 500-character limit (`INVALID_ARGUMENT` above it).
  Each 30-session page includes `session`, `projectName`, `metadataMatch`, the
  full matching `messageCount`, and at most two `matches` containing
  `messageId`, `role`, `createdAt`, and a `snippet` containing the matching
  sentence or line. Long sentences are capped to a match-centered 180-character
  window, extended when needed to preserve the complete literal query.
  `nextOffset: null` marks the last page. Sort by updated time descending and
  session ID ascending; exclude soft-deleted sessions. Empty queries return no
  hits because the renderer owns its recent-session presentation.
- `search.context({ sessionId, messageId, query, direction? })` — resolve a
  stable message ID in the owning, non-deleted session's JSONL layout. Default
  `direction: "around"` returns up to 21 nearby message text projections;
  `"before"` / `"after"` returns up to 20 messages excluding the anchor. Return
  `messages`, `hasMoreBefore`, `hasMoreAfter`, `previousMatchId`, and
  `nextMatchId`. Adjacent matching IDs follow transcript sequence order and
  have no 100-message cutoff. Context comes from canonical JSONL and is capped
  at 64 Ki characters per message; the target is centered on the query. Tool
  bodies, thinking, and attachments are omitted. Missing/deleted targets return
  `NOT_FOUND`; invalid directions or identifiers return `INVALID_ARGUMENT`.
  See [ADR session-content-search](../../adr/session-content-search.md).
- `artifacts.list` — Plan/Goal checkpoint artifacts for a session
- `keyboard.setGlobalShortcut` — host-owned native fallback for the plugin
  launcher chord where Electron cannot register it

### Audit
- `audit.append`

### Notification (D117)
- `notification.list`
- `notification.markRead`
- `notification.markAllRead`
- `notification.clear`

## 4a. Notification contracts (protocol v4)

```ts
type AppNotification = {
  id: string;
  kind: "task.completed" | "task.failed";
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode?: string;
  createdAt: string; // ISO-8601 UTC
  readAt?: string | null;
};

type SessionEndTurnParams = {
  turnId: string;
  status: "completed" | "error" | "aborted";
  errorCode?: string;
  usage?: unknown;
  createNotification?: boolean; // default true; Electron supplies visibility decision
};

type SessionEndTurnResult = {
  ok: boolean; // false when the turn was missing/already terminal
  notification?: AppNotification; // omitted when no row was inserted
};

type NotificationListParams = {
  unreadOnly?: boolean; // default false
  limit?: number;       // default/max 200
};

type NotificationListResult = {
  notifications: AppNotification[]; // newest first
  unreadCount: number;               // global count, independent of filter
};
```

- `notification.markRead({ id }) -> { ok }` is idempotent. `ok=false` means
  the id does not exist; an already-read row remains successful.
- `notification.markAllRead({}) -> { ok: true }` updates every unread row in
  one transaction.
- `notification.clear({}) -> { ok: true }` deletes inbox rows only.
- No `notification.created` JSON-RPC server notification is emitted. Electron
  receives the inserted record directly from `session.endTurn`, avoiding a
  second ordering channel between terminal turn persistence and UI refresh.
- `createNotification=false` suppresses only inbox insertion; the running turn
  still reaches its requested terminal state in the same transaction. Missing
  or non-boolean values default to true so unknown/stale UI state cannot lose a
  notification.
- `sessionTitle` is the stable session-name snapshot stored with the row.
  Localized event title/body prose is derived by Electron/renderer and never
  crosses host RPC.

## 5. Tool execute contract

### `tools.execute` params

```ts
type ToolsExecuteParams = {
  sessionId: string
  turnId?: string
  toolCallId: string
  toolName: string
  args: unknown
  /** Diagnostic/request context only; never used for authorization. */
  requestedMode?: "plan" | "goal" | "agent"
  expectedCommandShellId?: CommandShellId
  /** Bash only: dialect pinned by the same runtime turn. */
  expectedCommandShellDialect?: "powershell" | "cmd" | "posix"
  /** Bash only: host default 60000; accepted override 1000..21600000. */
  timeoutMs?: number
}
```

Authoritative mode and workspace resolution are session-scoped:

1. Host loads `sessionId` and resolves its persisted `project_id`/path.
2. Host reads the persisted `sessions.mode` and validates it as `plan | agent`.
   A conflicting `requestedMode` is ignored for authorization and recorded only
   as diagnostic data.
3. That path becomes the tool sandbox root for permission preview, execution,
   artifact paths, and audit context. A tool's explicit `path` may name an
   outside location only after the host applies the outside-path permission
   rule; successful external results retain an absolute canonical path.
4. The mutable `workspace.get` selection is not consulted for a valid durable
   session, so switching a retained project tab cannot redirect a background
   call.
5. A durable path-less session resolves no root and receives
   `WORKSPACE_REQUIRED` where the tool requires one. A selected project is not
   inherited.
6. Legacy calls whose session does not exist may temporarily fall back to the
   selected workspace; new renderer flows must always provide a valid
   `sessionId`.
7. A database/session-resolution error returns `INTERNAL` and fails closed;
   only a confirmed missing session may use the legacy fallback.

For `Read`/`Glob`/`Grep`/`Write`/`Edit`, the host classifies an explicit path
outside the workspace and scratch roots before the low-risk auto-allow rule.
`auto` executes it, while `ask` and `accept-edits` emit
`permissions.request`; denial, timeout, or cancellation returns `TOOL_DENIED`
without executing the operation. Relative `..` and symlink escapes use the
same classification. Bash's working directory and implicit recursive walks do
not inherit this exception.

Before generic permission evaluation, host-core applies the mode policy:

- Plan and Goal allow `Read`, `Glob`, `Grep`, `BrowserPreview`, `Bash`, and the
  kind's submit tool (`SubmitPlan` / `SubmitGoal`) as applicable to the live
  planning state.
- Plan and Goal deny `Write`, `Edit`, every plugin tool, and unknown tools under
  all permission modes and grants. The host reads the session's **durable** mode
  for this check, so a sidecar claiming `agent` in `tools.execute` cannot widen
  it, and the `*_IN_PLAN` error codes are shared by both kinds.
- Plan and Goal `Bash` follows the resolved permission mode: `ask` and
  `accept-edits`
  emit `permissions.request`; `auto` executes without confirmation and may
  mutate. The host re-resolves the effective shell ID/dialect and requires the
  exact `expectedCommandShellId` and `expectedCommandShellDialect` before
  permission evaluation and again before spawn; it streams stdout/stderr
  separately. A configured shell may fall back to the first available platform
  shell before the turn pin is created, but execution never changes shell
  after the pin.
- Agent applies the normal registered-tool and permission policy.

The visible tool list is not the security boundary; a forged RPC call is
authorized by this host-side matrix.

### result

```ts
type ToolsExecuteResult = {
  toolCallId: string
  ok: boolean
  isError?: boolean
  content: unknown
  durationMs: number
  denied?: boolean
  errorCode?: string
  // Workspace Write/Edit results may include content.details.review. The
  // record is persisted with the tool message and is independent of Git.
  // Bash command failures preserve content.exitCode/stdout/stderr while
  // setting ok=false, isError=true, and errorCode=TOOL_FAILED.
  // The agent runtime forwards isError into the tool transcript without
  // dropping the structured content/details needed for recovery.
}
```

### 5.1 Plan and Goal submission and approval contracts

`SubmitPlan` and `SubmitGoal` are handled as host transitions before generic
tool execution. The host preserves the exact Markdown bytes in a new unique
artifact under the kind's directory before publishing the proposal.

```ts
// Identical shape for both kinds; the tool name selects the kind.
type SubmitPlanParams = {
  title: string;
  markdown: string;
  question: string;
};

type ProposalKind = "plan" | "goal";

type PlanningState = "inactive" | "planning" | "awaiting_approval";

type GlobalPermissionMode = "ask" | "accept-edits" | "auto";

type PlanApprovalAction = "approve" | "reject";

type PlanProposalStatus =
  | "pending" | "approved" | "rejected"
  | "expired" | "interrupted";

type PlanExecutionState =
  | "queued" | "running" | "completed" | "interrupted";

type PlanArtifact = {
  relativePath: string; // `.pi/plan/<unique-name>.md` or `.pi/goal/<unique-name>.md`
  sha256: string;
  sizeBytes: number;
};

type PlanProposal = {
  id: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  // Which contract this approval carries; rows written before the
  // discriminator existed read back as `plan`.
  kind: ProposalKind;
  plan: string;
  markdown: string;
  title: string;
  question: string;
  status: PlanProposalStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  errorCode?: string;
  artifact?: PlanArtifact;
  version: number;
  executionId?: string;
  executionState?: PlanExecutionState;
};

type PlanExecution = {
  id: string;
  proposalId: string;
  sessionId: string;
  // Which contract was approved; selects the sidecar's execution instruction.
  kind: ProposalKind;
  plan: string;
  title: string;
  question: string;
  artifact: PlanArtifact;
  targetPermissionMode: GlobalPermissionMode;
  state: PlanExecutionState;
};

type PlansPendingResult = {
  plans: PlanProposal[];
  state?: PlanningState;
  // The contract being negotiated: the pending row's kind, else the session's
  // own contract mode. Absent when nothing is being negotiated.
  kind?: ProposalKind;
};

type PlanResolveIdentity = {
  proposalId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  version?: number;
};

type PlanResolveRequest =
  | (PlanResolveIdentity & {
      action: "approve";
      targetPermissionMode: GlobalPermissionMode;
    })
  | (PlanResolveIdentity & { action: "reject" });

type PlanResolutionResult = {
  ok: boolean;
  proposal: PlanProposal;
  state: PlanningState;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  execution?: PlanExecution;
};
```

Host notifications:

```text
method: "plans.changed"
params: {
  sessionId: string
  state: PlanningState
  kind?: ProposalKind
  proposalId?: string
  proposal?: PlanProposal
  action?: PlanApprovalAction
  targetPermissionMode?: GlobalPermissionMode | null
  execution?: PlanExecution | null
}

type ToolsOutputParams = {
  sessionId: string
  toolCallId: string
  commandShellId: CommandShellId
  stream: CommandShellOutputStream
  chunk: string
}

method: "tools.output"
params: ToolsOutputParams
```

`plans.changed` is emitted for Plan or Goal entry, submission, resolution,
execution claim/finish, and abort. Its top-level params are exactly the fields
shown; fields not applicable to a transition are omitted, and `kind` names the
contract so the renderer can pick the right mode chip and approval copy without
inspecting the projected state. For `plans.resolve`, the
host emits `targetPermissionMode` and `execution` as JSON `null` when no value
exists. Electron forwards this notification unchanged through
the shared `IPC.event.plansChanged` renderer channel.

`plans.resolve` accepts only an authenticated, still-pending request whose
proposal, session, turn, tool-call, and version match. `approve` requires an
explicit permission mode and atomically commits the `plan_approvals` row to
`status = approved`, assigns `execution_id`, sets `execution_state = queued`,
sets `sessions.mode = agent`, and stores the selected
`sessions.permission_mode`; that selection is not written into app settings
as the next approval default. Ask remains the product default. The same Agent then receives a new provider
request with Agent tools.

`reject` records `rejected` and leaves the session in its contract mode (Plan or
Goal). The absolute
30-minute deadline records `expired` with `PLAN_APPROVAL_TIMEOUT`. Abort, host
restart, sidecar restart, or persistence failure records `interrupted`. Before
serving RPC after startup, the host transactionally interrupts prior pending
approvals and queued/running execution states. Pending, queued, and running
work is never replayed; queued/running interruption after approval leaves the
session in Agent. The process epoch is internal and is not a wire or database
field.

### 5.2 Shell catalog

```ts
type CommandShellId =
  | "windows-powershell"
  | "windows-pwsh"
  | "cmd"
  | "git-bash"
  | "bash";

type CommandShellOption = {
  id: CommandShellId;
  label: string;
  dialect: "powershell" | "cmd" | "posix";
  available: boolean;
  isDefault: boolean;
};

type CommandShellCatalog = {
  configuredId: CommandShellId | null;
  effective: CommandShellOption | null;
  fallback: boolean;
  choices: CommandShellOption[];
};

type CommandShellOutputStream = "stdout" | "stderr";
```

`commandShells.list` returns the host discovery result. Settings writes store
only a catalog ID and reject unknown, unavailable, or wrong-platform IDs with
`COMMAND_SHELL_INVALID`. If a persisted ID later becomes unavailable, the
catalog selects the first available platform shell and sets `fallback: true`.
A Bash request includes the pinned effective ID and dialect from the same turn;
host-core rejects a changed ID or dialect with `COMMAND_SHELL_CHANGED` before
permission evaluation and before spawn. Identity is not an executable path
hash.

## 6. Permission request notification

Host may emit:

```ts
method: "permissions.request"
params: {
  requestId: string
  sessionId: string
  toolCallId: string
  toolName: string
  risk: "low" | "medium" | "high"
  argsPreview: unknown
  reason: string
  timeoutMs: 120000
  expiresAt: string  // Absolute UTC deadline; omitted by older hosts.
}
```

Electron/UI resolves via:

```ts
method: "permissions.resolve"
params: {
  requestId: string
  decision: "allow-once" | "allow-session" | "deny"
}
```

Timeout behavior (**D005**): after 120s unresolved → deny.

`permissions.pending` returns the open requests as Host state (D374/D375):
`{ requests: PendingPermission[] }`, oldest first, optionally scoped by
`sessionId`. Each entry carries the same fields as the `permissions.request`
notification plus `createdAt` and `remainingMs`. Its `expiresAt` is the same
absolute deadline, including when refreshing a legacy notification. Requests past
the timeout are omitted. A client that attaches after the notification was
emitted reads this list and answers through the unchanged
`permissions.resolve`; the notification path itself does not change.

## 7. Error codes

JSON-RPC errors carry a numeric `code` plus `data.errorCode`, the stable
string from [08-error-codes](08-error-codes.md). Several string codes share a
numeric slot; the string is the contract, the number is transport detail.

| code | errorCode | meaning |
|---|---|---|
| 1000 | INTERNAL | unexpected host failure |
| 1001 | UNAUTHORIZED | missing/invalid handshake or capability |
| 1001 | HOST_SHUTTING_DOWN | the host is draining after EOF and refused the call |
| 1002 | INVALID_PARAMS | schema validation failed |
| 1002 | MODEL_ALIAS_TOO_LONG | provider row alias exceeds 60 code points |
| 1003 | NOT_FOUND | entity missing (legacy slot, kept for old callers) |
| 1006 | RATE_LIMITED | a per-caller budget window was exhausted |
| 1007 | NOT_FOUND | entity missing |
| 1007 | SESSION_NOT_FOUND | the named session does not exist; tool requests never fall back to the global workspace |
| 1008 | CONFLICT | busy/conflict state |
| 1008 | AGENT_BUSY | the session has a running turn |
| 1009 | PLUGIN_INVALID | manifest/validation failure |
| 1010 | PLUGIN_LOAD_FAILED | enable/load failure |
| 1011 | PROTOCOL_MISMATCH | `app.handshake` protocol version mismatch |
| 1012 | PLUGIN_INTEGRITY | package checksum/signature mismatch |
| 1013 | PLUGIN_PERMISSION_DENIED | plugin lacks the permission the call needs |
| 1014 | PLUGIN_NETWORK | marketplace download/catalog fetch failed |
| 1015 | MCP_INVALID | user MCP server definition failed validation |
| 1015 | PLAN_* | every Plan/Goal checkpoint failure (`PLAN_APPROVAL_TIMEOUT`, `PLAN_APPROVAL_STALE`, `PLAN_APPROVAL_INTERRUPTED`, `PLAN_SESSION_NOT_FOUND`, `PLAN_WORKSPACE_REQUIRED`, …) shares this slot; the string code distinguishes them |
| 1016 | SKILL_INVALID | user skill document failed validation |
| 1017 | SUBAGENT_INVALID | user subagent document failed validation |
| 1018 | CAPABILITY_INVALID | agent capability root/scope setting failed validation |
| 1019 | PLUGIN_CANCELLED | the user cancelled a marketplace install while it was downloading |
| 1020 | PLUGIN_MARKET_NOT_PUBLISHED | the platform has the version and is not offering it yet |
| 1021 | PLUGIN_MARKET_ARCHIVED | the plugin was withdrawn from the platform |
| 1022 | PLUGIN_MARKET_NOT_FOUND | the platform does not have that plugin or version |
| 1023 | PLUGIN_MARKET_RATE_LIMITED | the download endpoint asked the client to wait |
| 1024 | PLUGIN_MARKET_NO_SOURCE | no distribution target can serve the package |
| -32029 | HOST_OVERLOADED | RPC dispatcher capacity exhausted |
| -32601 | — | unknown method |
| -32700 | — | unparseable request line |
| 1002 | LIMIT_EXCEEDED | an NDJSON request line over 64 MiB; Electron rejects the write before it reaches the pipe; if the host still sees it, the remainder of the line is drained, the reply keeps the request id when it can be peeked from the prefix, and the stdin reader keeps running |


Tool outcomes (`TOOL_DENIED`, `TOOL_TIMEOUT`, `PATH_OUTSIDE_WORKSPACE`,
`WORKSPACE_PATH_DENIED`, `WRITE_DISABLED_IN_PLAN`, `SHELL_NOT_FOUND`,
`COMMAND_SHELL_CHANGED`, …) are not JSON-RPC errors: `tools.execute` returns
`ok: false` with `errorCode` in the result (§5).

## 8. Concurrency / ordering

1. Requests may be concurrent within the dispatcher cap. Read/search tools may
   run in parallel; `Write`/`Edit` are bounded and FIFO-ordered per session,
   with at most one mutation in flight for a session.
2. Different sessions may continue concurrently across retained project tabs;
   each resolves its own project root and grants
3. Notifications may arrive anytime after handshake
4. `tools.output` preserves stdout/stderr separation and notification order;
   it is scoped to its session/tool call and has no turn or ordering fields;
   final results remain bounded
5. Abort is idempotent and shuts down the complete Bash process tree
6. Plan and Goal approval requests are proposal/session/turn/tool-call/version
   scoped;
   only one pending approval and one queued/running execution exists per
   session, and resolution is serialized by host-core
7. Startup transactionally interrupts pending approvals and queued/running
   execution states before RPC service. Late renderer responses fail closed;
   pending interruption keeps the session's contract mode and an
   already-approved queued/running interruption keeps Agent.
8. A session fork is one host-owned snapshot operation. The source transcript
   is never rewritten, and a handled child write/index failure leaves no
   visible session or orphan transcript file. A process crash follows D119's
   existing orphan-transcript recovery policy.
9. An ordinary message-scoped fork ends inclusively at `throughMessageId`;
   SideAsk expands its anchor to the completed turn end. It still remaps message/tool-call ids and
   creates no runtime or revision state, so later child reseed/cache state is
   isolated by the new session id.

## 9. Logging rules

- Never log API keys/secrets
- Tool args may be redacted in audit previews
- Every tools.execute gets trace id = `toolCallId`

## 10. Acceptance

1. Electron spawns host and completes handshake
2. health method returns ok
3. denied tool path returns `TOOL_DENIED`
4. timeout path returns deny decision after 120s
5. switching the selected workspace from A to B does not change the tool root
   of a call issued by session A
6. Protocol v4 `session.endTurn` creates/returns exactly one notification for
   unseen completed/failed turns and none for visible-current, aborted, or
   repeated terminal updates
7. Notification list/unread/read-all/clear round-trip through host-core and
   remain bounded to the newest 200 durable rows
8. Forking an idle session produces an independently mutable child with the
   same active transcript and durable execution configuration while leaving
   the source and its regenerate revisions unchanged
9. Ordinary message forks exclude later source rows. SideAsk copies the full
   selected completed turn and excludes later turns, even while a later source
   turn runs. Unknown/unsafe anchors create no child
10. A forged `requestedMode` cannot authorize a tool against the durable mode;
    Plan and Goal deny Write/Edit/plugin/unknown tools and apply permission
    prompts to Bash according to `ask`/`accept-edits`/`auto`
11. SubmitPlan and SubmitGoal write exact Markdown bytes to a unique
    `.pi/plan/*.md` or `.pi/goal/*.md` file with
    hash/size and structured title/question fields; only matching
    approve/reject responses can resolve the live `plan_approvals` row, and a
    submit tool run against the other kind fails with `PLAN_KIND_MISMATCH`
    without writing an artifact
12. Plan and Goal expiry, abort, crash, scheduled rejection, and stale responses
    produce the documented durable statuses and events
13. Bash validates the pinned shell ID/dialect, streams stdout/stderr, enforces
    the 60s default/bounded override, and shuts down the complete process tree

### Fast mode additive fields

`session.create` accepts optional boolean `fastMode`, default false.
`session.configure` accepts it for the next turn; omitted/null preserves it,
other types return `INVALID_PARAMS`. List/get/search summaries expose it and
forks copy it. Configuration changes remain blocked by running turns and
pending/queued/running Plan/Goal work; same-value requests remain idempotent.
New workers and scheduled sessions do not inherit Fast. This is additive to
protocol v11; storage migration is v27 → v28 with a pre-upgrade backup.
