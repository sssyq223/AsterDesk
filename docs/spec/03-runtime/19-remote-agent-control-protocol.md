# 19. Remote Agent Control Protocol

## Read-only plugin workspace files

`workspace/pluginFiles` is an owner-only, `remote-host` profile operation and is
not a mutation. Hosts advertise the optional `workspacePluginFiles` capability;
older hosts remain compatible and Desktop reports unsupported access explicitly.
The request contains the persisted bound root `path`, `operation` (`list` or
`preview`), root-relative `ref`, and the plugin's read `scope`. Desktop resolves
the host/root from the opaque project identity, never from a plugin-selected host.
The result is schema-validated classified preview or a bounded direct-child list.
The remote host enforces scope, credential denial and canonical containment for
requested and resolved paths. No remote write operation is added. Connection
failure, capability absence and invalid results must not become empty success.

- Protocol name: `PI Remote Agent Control Protocol` (`RACP`)
- Version: `1.0`
- Status: Target specification; post-MVP
- Decision: D373 / ADR 0205, amended by D374 and D375
- Transport profiles: `RACP-WS` (normative v1 binding; first deployed over an
  SSH tunnel), `RACP-HTTP` (browser profile; deferred), `RACP-GRPC`
  (reserved)

This document is normative for the remote control contract. It defines the
operation model once and maps it to transports. It does not change the
existing Electron IPC, sidecar JSON-RPC, Rust host-core RPC, or local MCP
protocols.

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHOULD**, **SHOULD NOT**,
and **MAY** are to be interpreted as requirements for a future implementation.

## 1. Contract boundaries

RACP controls a running Agent Host. It is not:

- a public version of Electron IPC;
- a public version of `host.proxy`;
- a host-core network protocol;
- a provider or model API proxy;
- an arbitrary command/shell API;
- the local MCP control plane; or
- the withdrawn subagent A2A/Peer protocol.

The Agent Host remains responsible for authentication context, authorization,
workspace selection, tool policy, permission decisions, persistence, and
provider credentials. A RACP server MUST route a request through those same
authorities rather than reproducing them in a Gateway or client.

RACP v1 is a strict subset of what the local desktop can do. The remote-host
profile in §6.2 is the v1.1 addition that lets the desktop itself act as the
Remote Client of a `pi-host` on another machine (D375); operations that stay
deferred are listed in §6.3 so that no binding invents them under another
name.

## 2. Terminology

| Term | Meaning |
|---|---|
| Host | The logical Agent Host that owns sessions and executes turns |
| Client | A UI, CLI, native application, or service controlling a Host |
| Gateway | An optional authenticated router between Clients and Hosts |
| Session | A durable conversation and workspace/project binding |
| Turn | One admitted prompt and its whole model/tool lifecycle; it equals the local `turnId` returned by `agent/prompt`, not one local `turn_start`/`turn_end` model round |
| Item | A durable unit inside a Turn: a message, a tool call, or a compaction checkpoint |
| Event | An ordered state or progress notification for a Session or a Host |
| Durable event | An event that receives a sequence number and is retained for replay |
| Ephemeral event | A progress event that is delivered live, never sequenced, and never replayed |
| Epoch | A Host-generated identifier for one continuous sequence stream of a Session |
| Cursor | An `{ epoch, sequence }` position inside a Session's durable event stream |
| Principal | The authenticated user, device, service, or Gateway identity |
| Binding | A transport-specific encoding of the RACP operations |
| Host link | The outbound Gateway-to-Host connection that relays logical client connections |

## 3. Version and initialization

Every remote connection MUST begin with `connection/initialize`. No other
request, notification, or server request is valid before the initialization
response and the client's `notifications/initialized` notification.

The client sends:

```json
{
  "jsonrpc": "2.0",
  "id": "init-1",
  "method": "connection/initialize",
  "params": {
    "protocolVersion": "1.0",
    "client": {
      "name": "asterdesk-web",
      "version": "0.1.0"
    },
    "bindings": ["RACP-WS", "RACP-HTTP"],
    "capabilities": {
      "eventReplay": true,
      "approvals": true,
      "inputRequests": true,
      "attachments": true,
      "turnQueue": true,
      "hostEvents": true,
      "history": true,
      "toolRelay": true,
      "terminal": true
    },
    "maxReceiveBytes": 1048576
  }
}
```

The Host returns:

```json
{
  "jsonrpc": "2.0",
  "id": "init-1",
  "result": {
    "protocolVersion": "1.0",
    "server": {
      "name": "asterdesk-agent-host",
      "version": "0.1.0"
    },
    "connectionId": "conn_01J...",
    "principal": {
      "subject": "user_123",
      "roles": ["viewer", "controller"]
    },
    "capabilities": {
      "eventReplay": true,
      "snapshot": true,
      "approvals": true,
      "inputRequests": true,
      "attachments": true,
      "serverRequests": true,
      "turnQueue": true,
      "hostEvents": true,
      "history": true,
      "remoteHostProfile": true,
      "toolRelay": true,
      "terminal": true,
      "notifications": false,
      "bindings": ["RACP-WS"]
    },
    "limits": {
      "maxFrameBytes": 1048576,
      "maxPromptBytes": 262144,
      "maxAttachmentBytes": 52428800,
      "maxSubscriptionsPerConnection": 8,
      "maxQueuedTurnsPerSession": 8,
      "replayWindowEvents": 10000
    },
    "policy": {
      "remoteMaxPermissionMode": "ask",
      "applyCeilingToPairedDevices": false,
      "approvalLifetimeMs": 1800000
    }
  }
}
```

The Host MUST reject unsupported major versions with `PROTOCOL_MISMATCH`.
Minor-version additions are compatible when the client can ignore unknown
fields and the Host does not require an unadvertised capability.

`policy` is informational. It tells a client which permission ceiling applies
to turns it starts (§7.3) and how long an approval stays answerable (§12). A
client cannot change either value through RACP.

## 4. Message envelopes

### 4.1 JSON-RPC profiles

`RACP-WS` uses JSON-RPC 2.0 messages. Each WebSocket text frame contains one
complete UTF-8 JSON-RPC message. Binary frames are rejected on client
connections. JSON-RPC batch requests are not supported.

`RACP-HTTP` maps each operation to one HTTP request with an equivalent JSON
operation body; it does not require a JSON-RPC envelope. Responses are JSON
domain objects. The request context is carried in the operation body and, where
available, the equivalent `X-Request-Id`, `Idempotency-Key`, and
`If-Match-Revision` headers. Event streaming uses `text/event-stream`; each
SSE `data` field contains one `EventEnvelope` JSON object, not a JSON-RPC
notification.

Requests that mutate state MUST include an application-level
`idempotencyKey`, stable for the lifetime of a retry. JSON-RPC `id` identifies
the transport request; it is not the idempotency key.

### 4.2 Common request fields

```ts
type RequestContext = {
  requestId: string
  idempotencyKey?: string
  expectedRevision?: number
  traceparent?: string
}
```

The binding maps `RequestContext` into the JSON-RPC `params.context` object,
HTTP headers, or transport metadata. A Gateway MUST preserve the context values
and MUST NOT replace an idempotency key while retrying a request.

### 4.3 Server notifications and requests

The WebSocket binding MAY send server notifications and server-initiated
requests. A server request has its own JSON-RPC id and MUST receive a response
on the same logical client connection (§11.4 defines how a Gateway relays that
connection).

The HTTP/SSE binding cannot require a client to answer a server-initiated JSON-
RPC request. It represents approval and input requests as events and requires
the client to call the corresponding `approval/respond` or `input/respond`
HTTP endpoint.

## 5. Canonical resources

The following shapes define the semantic model. They are authored as typebox
schemas in `packages/shared` (frozen decision 28); the JSON Schema fixtures and
any future Protobuf file are generated from that source (§14). Every binding
MUST preserve field meaning and state transitions.

### 5.1 Session

```ts
type Session = {
  id: string
  title: string
  projectId?: string
  workspaceLabel?: string
  providerId?: string
  modelId?: string
  thinkingLevel?: string
  mode: "agent" | "plan" | "goal"
  status: "idle" | "running" | "waiting_permission" | "aborted" | "error"
  planningState: "inactive" | "planning" | "awaiting_approval"
  permissionMode: "ask" | "accept-edits" | "auto"
  activeTurnId?: string
  queuedTurnIds: string[]
  revision: number
  createdAt: string
  updatedAt: string
  lastTurnStartedAt?: string
  lastTurnStatus?: "completed" | "failed" | "canceled" | "interrupted"
}
```

`status` and `planningState` mirror the local session state machine
(`10-session-state-machine.md` §0–§1): `planningState` is the Plan/Goal
projection and `awaiting_approval` means a pending contract approval exists
even though no turn is running. An absolute workspace path MUST NOT be
included unless the principal has an explicit path-disclosure scope. A
`workspaceLabel` is display-only.

`lastTurnStartedAt` is the host timestamp of the most recently started main
turn. Remote desktop status restores it as epoch milliseconds only for a
running or permission-waiting session with an active turn ID and no terminal
`lastTurnStatus`. An acknowledged next turn must not inherit the previous
start. Missing or invalid timestamps are omitted, not replaced by local time.

`lastTurnStatus` is the outcome of the latest known main turn in the current
Host lifetime. Normal completion, failure, cancellation, and interruption all
release the session back to `idle`; clients MUST NOT infer successful completion
from `idle` alone. The optional outcome is included in catalog, attach, and
snapshot session records, and is cleared when a new main turn starts. Child
agent events and canceling a queued input do not mark the main turn completed.
Hosts without a known result (including after restart) omit it. Mobile lists
show the current active state first, then an explicit outcome badge when idle.

`providerId`, `modelId`, and `thinkingLevel` are non-secret session metadata.
They let a remote composer render and update the same durable configuration as
the desktop without exposing provider credentials.

### 5.2 Turn

```ts
type Turn = {
  id: string
  sessionId: string
  status:
    | "queued"
    | "running"
    | "waiting_approval"
    | "waiting_input"
    | "completed"
    | "interrupted"
    | "failed"
    | "canceled"
  admission: "reject_if_busy" | "queue"
  queuePosition?: number
  effectivePermissionMode: "ask" | "accept-edits" | "auto"
  idempotencyKey?: string
  startedAt?: string
  endedAt?: string
  error?: RemoteError
}
```

Only one turn per session may be `running`, `waiting_approval`, or
`waiting_input`. Up to `maxQueuedTurnsPerSession` turns may be `queued`; the
Host releases them first-in first-out after the active turn's terminal event.
Queued turns and their idempotency keys are persisted by Rust host-core
(D375), so a Host restart restores the queue in order. A restored queue is
held; release resumes on the first controller attach, local or remote, so a
reboot never starts work unattended.
`canceled` is the terminal state of a queued turn that never started;
`interrupted` is the terminal state of a started turn that was stopped or
aborted. Terminal turns are immutable.

`effectivePermissionMode` is the mode the Host actually applied to the turn
after the remote permission ceiling in §7.3. It never changes the durable
`Session.permissionMode`.

### 5.3 Event envelope

```ts
type EventEnvelope = {
  eventId: string
  scope: "session" | "host"
  sessionId?: string
  turnId?: string
  epoch: string
  sequence?: number
  afterSequence?: number
  revision: number
  kind: EventKind
  occurredAt: string
  parentToolCallId?: string
  agentName?: string
  payload: unknown
}

type EventKind =
  | "session.created"
  | "session.changed"
  | "session.archived"
  | "host.changed"
  | "turn.queued"
  | "turn.started"
  | "turn.completed"
  | "turn.interrupted"
  | "turn.failed"
  | "turn.canceled"
  | "turn.activity"
  | "item.started"
  | "item.delta"
  | "item.completed"
  | "tool.progress"
  | "terminal.changed"
  | "terminal.output"
  | "approval.requested"
  | "approval.resolved"
  | "input.requested"
  | "input.resolved"
  | "resync.required"
```

Durable events carry `sequence`. Ephemeral events (`turn.activity`,
`item.delta`, `tool.progress`, `terminal.output`) carry `afterSequence`
instead: the sequence of the last durable event they follow. Ephemeral events are never retained,
never replayed, and never counted against the replay window; the snapshot's
`activeItems` carry the content they accumulated (§5.4). A client applies gap
detection to `sequence` only.

`sequence` is allocated by the Host, starts at `1` for a new epoch, is
strictly increasing inside that epoch, and is never derived from
`occurredAt`. A new `epoch` starts whenever the Host cannot prove continuity,
for example after a Host process restart; the pair `(epoch, sequence)` is
therefore never reused for a Session. A Gateway MUST forward both unchanged.

`parentToolCallId` and `agentName` are set on every event emitted inside a
subagent, exactly as on the local `AgentEventEnvelope` (ADR 0062), so a remote
transcript can nest delegate rows the same way the desktop does.

Turn-scoped kinds carry the shared normalized `AgentEvent` unchanged under
`payload.event`, plus `payload.itemType` for item kinds, so a remote client can
reuse the desktop transcript reducer instead of implementing a second one. The
mapping is fixed:

| Local `AgentEvent.type` | RACP `kind` | Durable | Notes |
|---|---|---|---|
| `agent_start` | `turn.started` | yes | `turn.queued` precedes it for queued admissions |
| `agent_end` | `turn.completed` or `turn.interrupted` | yes | `interrupted` when the Host recorded the turn as aborted or stopped |
| `error` (terminal) | `turn.failed` | yes | Carries the normalized `AppError` |
| `turn_start`, `turn_end`, `status` | `turn.activity` | no | Model rounds and activity phases such as `waiting-model`, `compacting`, `waiting-subagents` |
| `message_start` | `item.started` | yes | `itemType: "message"` |
| `message_update` | `item.delta` | no | `stream: \"delta\"` plus `deltaText`/`deltaThinking`; content is complete in `item.completed` (D412) |
| `message_end` | `item.completed` | yes | Full `UiMessage` |
| `tool_start` | `item.started` | yes | `itemType: "tool"` |
| `tool_update` | `tool.progress` | no | Partial results are complete in `item.completed` |
| `tool_end` | `item.completed` | yes | Full result with `isError` and usage |
| `compaction_start`, `compaction_end` | `item.started`, `item.completed` | yes | `itemType: "compaction"`; compaction adds a transcript row locally (D203) |
| `planning_state`, host `plans.changed` | `session.changed` | yes | Planning projection and contract approval state |
| `tool_permission_request` | `approval.requested` | yes | `kind: "tool"` |
| host `plans.changed` with a `pending` proposal | `approval.requested` | yes | `kind: "plan"` or `"goal"`; resolution arrives as `approval.resolved` plus `session.changed` |
| `asktool_request` | `input.requested` | yes | Same questions as the local asktool card |

`turn.completed` therefore maps to the local `agent_end`, never to the local
`turn_end`, which only closes one model round (`01-ipc-protocol.md` §6).

`terminal.changed` (durable) records a terminal opening, closing, or exiting.
`terminal.output` (ephemeral) carries pty bytes; it is recoverable only from
the terminal's bounded replay ring (§6.2), never from the event log.

An event payload that would exceed `maxFrameBytes` is emitted with
`payload.truncated: true` and a bounded preview; the complete item is
retrievable through `session/history` by `itemId`. Events are never dropped
to satisfy the frame limit.

### 5.4 Snapshot

```ts
type ItemSummary = {
  id: string
  turnId: string
  itemType: "message" | "tool" | "compaction"
  status: "streaming" | "completed"
  sequence?: number
  createdAt: string
  parentToolCallId?: string
  agentName?: string
  content: unknown
}

type SessionSnapshot = {
  session: Session
  activeTurn?: Turn
  queuedTurns: Turn[]
  items: ItemSummary[]
  activeItems: ItemSummary[]
  pendingApprovals: ApprovalRequest[]
  pendingInputs: InputRequest[]
  hasMoreHistory: boolean
  cursor: { epoch: string; sequence: number }
  revision: number
  generatedAt: string
}
```

`items` is the newest bounded page of completed items; older pages come from
`session/history`. `activeItems` are the in-flight message and tool items with
the content accumulated so far, which is why ephemeral deltas need no replay;
the Host builds them from the same in-flight state that feeds the local
inflight checkpoint (D299). `pendingApprovals` and `pendingInputs` let a
late-attaching client render open requests that were raised before it
subscribed. A snapshot is valid only together with its `cursor` and
`revision`.

Every Host queue mutation, including desktop IPC admission, editing, reordering,
cancellation and dispatch, publishes a durable session-scope `session.changed`
with `{ sessionId, queuedTurns: Turn[] }`. This ordered metadata array omits
`queuedInput`; single-turn events and snapshots provide prompt content, which
the client retains by turn ID. The array replaces queue membership and delivery
order; an empty array clears it. Host-scope `session.changed` continues to
invalidate the session catalogue. A queue update must not restore composer text
or change the active turn. On reconnect, the snapshot supplies the full queue.

A LAN mobile tab may restore small, locally generated JPEG thumbnails for its
own queued uploads after reload. Scope them to the paired host and device,
session, and turn or pending submission key, never a filename or queue position.
The optional, bounded session storage cache contains no original uploads,
filenames, prompt text or credentials. Expire entries after one hour and
retire them on confirmed removal, dispatch or pairing reset. Missing or
unavailable previews must not delay or repeat admission or change queue order.

The mobile composer offers a local picker for a leading slash. Exact
`/compact`, `/new`, `/agent`, `/plan` and `/goal` actions are not prompts.
Other text, including paths and unknown commands, retains normal submission.
The context meter and `/compact` share the idle-session checkpoint action.
During a turn or compaction, explain the busy state without interrupting,
queuing another checkpoint or discarding the draft.

The mobile composer associates each pending submission with its session and
idempotency key. A late response must not update another selection or clear
subsequent input/attachments. If a lost response temporarily restores a failed
submission as a draft, a queue event or recovery snapshot confirming that key
removes only that unchanged restored draft, preserving later user edits.

At normal zoom the fixed mobile composer follows the bottom of the visual
viewport, including focus-induced panning. Reserve the covered area below
the transcript only when the layout viewport has not already resized. Keep
the newest message above the composer when following the tail and preserve
manual reading position when the keyboard opens or closes. Both assistant
and regular conversations scroll within their own visible bounds. Following
replies, positioning submitted prompts and restoring older history must not
scroll the page. Clip messages above the opaque, shadow-free composer.
Recheck the visible viewport after foregrounding, page restoration and
prompt focus changes even when no viewport event fires. With the keyboard
open, keep a small gap above the visible viewport edge. In assistant chats,
place the draft above the attachment, model and submit controls. The model
shortcut opens the existing session options. Regular chats stay compact.

### 5.5 Approval and input request

Approval decisions are a superset of the local vocabulary, never a
simplification of it. A tool approval offers the local
`ToolPermissionResolution` decisions; a Plan or Goal approval offers the local
`plans.resolve` actions plus the explicit permission-mode selection the
desktop requires (`10-session-state-machine.md` §3.13).

```ts
type ToolApprovalDecision = "allow-once" | "allow-session" | "deny"
type ContractApprovalDecision = "approve" | "reject"

type ApprovalRequest = {
  id: string
  sessionId: string
  turnId: string
  kind: "tool" | "plan" | "goal"
  summary: string
  expiresAt: string
  revision: number
  toolName?: string
  risk?: "low" | "medium" | "high"
  agentName?: string
  parentToolCallId?: string
  title?: string
  question?: string
  artifact?: { relativePath: string; sha256: string; sizeBytes: number }
  allowedDecisions: ToolApprovalDecision[] | ContractApprovalDecision[]
  allowedPermissionModes?: Array<"ask" | "accept-edits" | "auto">
}

type ApprovalResponse = {
  approvalId: string
  decision: ToolApprovalDecision | ContractApprovalDecision
  permissionMode?: "ask" | "accept-edits" | "auto"
  context: RequestContext
}

type InputRequest = {
  id: string
  sessionId: string
  turnId: string
  expiresAt: string
  agentName?: string
  parentToolCallId?: string
  questions: Array<{
    id: string
    question: string
    options: string[]
    multiSelect: boolean
  }>
}

type InputResponse = {
  inputId: string
  answers: Array<string[] | null>
  context: RequestContext
}
```

Rules:

1. `allow-session` grants the tool by name for the rest of the Session
   (frozen decision 18). The Host offers it to a remote approver only when its
   policy allows session grants from remote principals; otherwise
   `allowedDecisions` omits it.
2. A Plan or Goal approval is a session-level transition, not an in-turn wait.
   `turnId` identifies the submitting turn, the request outlives that turn,
   `Session.planningState` is `awaiting_approval` while it is pending, and a
   Host restart interrupts it without replay. `approve` requires
   `permissionMode` from `allowedPermissionModes`; the desktop default is
   `ask`.
3. An `InputResponse` answer of `null` means the question was skipped; the
   whole array may be `null` entries when the user declined the prompt, which
   is the local `AskToolResolution` contract. Pending asktool inputs are not
   approvals. Their required v1 `expiresAt` string is empty (no deadline).
   Mobile clients ignore synthetic input deadlines from older Hosts. Use
   `pendingInputs`, `input.requested` and `input.resolved` instead; an answer,
   matching tool completion or turn cancellation closes the request.
4. Approval summaries MUST be safe to display. Raw provider credentials,
   secret values, and unbounded tool results are never included.
5. Expiry maps the local `PERMISSION_TIMEOUT` and `PLAN_APPROVAL_TIMEOUT`
   outcomes to `APPROVAL_EXPIRED`; the tool is never executed after expiry.

### 5.6 Attachment

```ts
type Attachment = {
  id: string
  sessionId: string
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  status: "pending" | "ready" | "expired" | "rejected"
  expiresAt: string
}
```

Remote turns reference attachment ids. They MUST NOT send a local absolute path
and MUST NOT make a remote client path visible to host tools.

### 5.7 Host and project summaries

```ts
type HostSummary = {
  id: string
  label: string
  status: "online" | "offline"
  lastSeenAt: string
  protocolVersion: string
}

type ProjectSummary = {
  id: string
  label: string
  archived: boolean
}
```

`HostSummary` exists only behind a Gateway, which is the only place a principal
has more than one Host. `ProjectSummary` never contains an absolute path unless
the principal has the path-disclosure scope.

## 6. Operation catalog

### 6.1 v1 operations

All operation names are lower-case, singular-resource paths. Every binding maps
to this same catalog.

| Operation | Role | Behavior |
|---|---|---|
| `connection/initialize` | authenticated | Negotiate protocol, capabilities, limits, and policy |
| `connection/ping` | authenticated | Return connection health and server time |
| `host/list` | authenticated | List Hosts visible to the principal; Gateway deployments only |
| `project/list` | viewer | List projects the principal may create sessions under |
| `assistant/snapshot` | paired owner | Read projected tasks, proposals, registrations, reports and reminders |
| `assistant/profile` | paired owner | Page confirmed active global memories by offset |
| `assistant/command` | paired owner | Open the primary assistant or submit a validated management command |
| `session/list` | viewer | List sessions visible to the principal |
| `session/get` | viewer | Return metadata and current state |
| `session/context` | viewer | Read the project branch, session file changes and checklist progress |
| `session/create` | controller | Create a session under an authorized project id |
| `session/attach` | viewer | Establish a session role and return a snapshot |
| `session/history` | viewer | Page older completed items backwards from an item id |
| `events/subscribe` | viewer | Subscribe to a session or host stream from a cursor |
| `events/unsubscribe` | viewer | Remove a subscription |
| `events/ack` | viewer | Acknowledge the highest applied durable sequence |
| `turn/start` | controller | Admit a turn immediately or into the Host queue; return `turnId` |
| `turn/get` | viewer | Return the current turn state |
| `turn/stop` | controller | Finish the current assistant/tool boundary, then end the turn; idempotent |
| `turn/interrupt` | controller | Abort the turn now; cancels a queued turn; idempotent |
| `turn/cancel` | controller | Remove a queued turn that has not started; idempotent |
| `turn/prioritize` | controller | Move a queued turn to the head of its session's queue; idempotent |
| `approval/respond` | approver | Resolve one live approval request |
| `input/respond` | controller | Resolve one live input request |
| `attachment/create` | controller | Reserve a bounded attachment slot |
| `attachment/complete` | controller | Verify an uploaded attachment hash and size |
| `tools/advertise` | owner | Advertise client-executed tools for a session; replaces the connection's previous set; cleared on disconnect |
| `session/revoke` | owner | Revoke a client or session membership |
| `session/archive` | owner | Archive an idle session |

The server MUST reject unknown operations with `METHOD_NOT_FOUND`. A client
MUST use capability discovery rather than assuming optional operations exist.

### 6.2 Remote-host profile (v1.1, required by rollout R2)

When the desktop is the Remote Client of a `pi-host` on another machine, the
renderer expects the session controls it has locally. These operations are
part of the contract from v1.1 and are advertised through the
`remoteHostProfile` capability. Each one keeps its local rule: configuration
and fork are idle-only, deletion is owner-only, and every workspace read is
resolved against the Session's durable root with the Host's ignore rules and
`PATH_OUTSIDE_WORKSPACE` boundary. Terminals run on the Host machine with the
session root as working directory and stream through `terminal.output`.

| Operation | Role | Behavior |
|---|---|---|
| `session/configure` | controller | Change mode, provider/model, thinking level, or permission mode while idle; same rules as `asterdesk/session/configure` |
| `session/fork` | controller | Fork an idle session, optionally through a message id, into a new idle session |
| `session/rename` | controller | Rename a session |
| `session/delete` | owner | Delete a session and its transcript on the Host |
| `session/compact` | controller | Run a manual context checkpoint on the active session |
| `session/retry-now` | controller | Request immediate retry of the session's pending provider reconnect; accepts `{ sessionId }`, returns `{ requested: boolean }`, and shares the desktop retry path |
| `model/list` | viewer | List configured, ready models and their non-secret labels, context windows, vision/reasoning flags, supported thinking levels, and default marker |
| `workspace/list` | viewer | List entries under the session root, bounded, honoring the Host ignore rules |
| `workspace/read` | viewer | Read one bounded file under the session root; images as data URLs |
| `workspace/diff` | viewer | Return the working-tree diff of the session root |
| `terminal/open` | controller | Open a pty on the Host with the session root as cwd; returns a terminal id and the bounded replay ring; policy-gated (security §4.1) |
| `terminal/input` | controller | Write bytes to an open terminal |
| `terminal/resize` | controller | Resize an open terminal |
| `terminal/close` | controller | Close a terminal; idempotent |
| `connection/pair` | authenticated | Exchange the single-use pairing token presented on the upgrade for a device credential (security §3.4); only valid on a pairing connection (D448) |
| `project/register` | owner | Register a Host directory as a project: the Host canonicalizes and validates the path and returns the project id (D448) |
| `project/delete` | owner | Remove a project record and its associated sessions without deleting files in the project directory |
| `project/browse` | owner | List directories under a Host path, bounded, for the remote folder picker (D448) |

### 6.3 Deferred operations

The desktop offers these locally. RACP does not expose them yet; the names
are reserved so a later minor version adds them under the same catalog and
no binding invents a substitute.

| Reserved operation | Local equivalent | Why deferred |
|---|---|---|
| per-turn model or thinking override | composer next-turn configuration | `session/configure` covers the idle case; per-turn overrides need their own policy review |
| provider, secret, and vendor account management | settings and secrets IPC | Explicitly out of scope; remote Host providers are configured over the SSH bootstrap channel |

`model/list` is discovery only. It MUST NOT expose API keys, OAuth tokens,
custom authorization headers, or secret-bearing provider settings.

## 7. Core operation shapes

### Read-only mobile session overview

Open the overview from the mobile chat header to see the branch, changes
and checklist in a right-hand drawer. Opening or refreshing reads once.
Close, session changes and disconnection clear the drawer and invalidate
outstanding replies. Older clients need no migration.

`session/context` accepts only `{sessionId}` (1–256 characters). The result
contains `sessionId`, nullable `branch`, `detached`, `files` and `todos`.
A missing project or unreadable branch yields null, distinct from detached
HEAD. An unavailable group is null, not an empty item list. Invisible or
mismatched sessions return `NOT_FOUND`; a missing catalog capability returns
`CAPABILITY_UNAVAILABLE` without disabling chat.

Read up to 200 recent messages with a 512 KiB history budget. `files` gives
`total`, optional `partial` for incomplete history and at most 50 `items`
with relative `path`, status `modified` and optional reliable `additions` and
`deletions`. Count successful, non-reverted session writes, not repository
status. `todos` gives `done`, `total` and text/status items from the latest
valid top-level progress receipt. Blocked steps remain visible; cancelled
steps do not count toward the denominator. Do not substitute an older list
when the latest successful receipt is clipped beyond recognition.

### 7.1 `session/attach`

A client can request `deferContextUsage: true` to render a bounded message
window before reconstructing model context. Hosts that defer the read signal
`snapshot.contextUsageDeferred: true`. Live usage may still be present.
After subscribing from the returned cursor, mobile reads the optional usage
projection separately. A failed or stale read cannot replace the conversation
or newer live counts. Omitting the flag preserves the original snapshot.

The mobile ordinary conversation composer uses two rows, with attachments,
model/thinking selection and send controls beneath the prompt. A registered
personal assistant uses the compact single-row composer with attachments and
send, without an inline model shortcut. Switching sessions or starting a new
conversation updates this layout from the selected session metadata.

The optional session field `personalAssistant: true` reflects registration on
the host. It is independent of title and mode and grants no permissions.
Mobile presents top-level conversation bubbles, attachments, short failure
messages and pending interactions. Internal session messages, child output,
tool details, model metadata, elapsed time and process steps stay out of
assistant bubbles. The assistant header prioritizes the visible approval or
input card over the generic busy indicator, without a running timer. Other
sessions retain their agent transcript.

Mobile assistant messages follow the desktop compact chat rhythm: each message
row has 5px vertical padding with no extra flex gap, and both user and assistant
bubbles have 9px vertical and 14px horizontal padding. Assistant prose inherits
the bubble's chat line height instead of ordinary long-form transcript leading.
Time markers keep a distinct 22px top and 6px bottom break. Ordinary transcripts
and interactive card touch targets retain their existing geometry.

Mobile assistant chats share the desktop time markers. Center a label above
the first valid visible timestamp, after a gap of at least five minutes or
on a local day change. Hidden rows never consume a break. Recompute after
loading history. Show hours and minutes today, label yesterday explicitly,
then add the weekday within the
current Monday-based week, otherwise add month and day, including the year
for other years. Refresh the viewing day on focus and visibility changes.

A long press on a mobile assistant message opens its full local date and
time, including seconds. Scrolling cancels the gesture. Show each accepted
SessionTask send or spawn once at its tool row while active or requiring
attention. Keep paused, failed and interrupted work visible. Move returned
and cancelled receipts to delegation history without removing transcript
records. Group time markers using only visible rows. A returned receipt
means the worker reported back. Acceptance requires the existing task workflow.

On desktop, the delegation overview preserves separate receipts for reused
workers and reveals more records in batches of twelve. On mobile, collapse
pending proposals to a single summary until expanded. Keep touch targets at
least 44 CSS pixels high. A single history button opens returned and cancelled
receipts from the loaded conversation, newest first, with work session links.
Neither receipt updates nor proposals automatically open a dialog.

The mobile Messages list, its search input and session count exclude registered
personal assistant sessions. Keep the complete session catalog for Assistant
navigation, subscriptions and history; filtering the list never deletes a
conversation. Titles do not determine whether a session is an assistant.

The mobile Assistant tab shares the desktop primary conversation. Its home
screen has one action to start or continue that conversation. Subpages use
back navigation to reach it. Task cards retain their own work session links.
Chat hides bottom navigation and offers a task shortcut. Messages and settings remain
available without a connection. Only paired owners can use assistant management.
Hosts without this optional port return `METHOD_NOT_FOUND`. Both LAN and relay
use the same operation handlers and desktop controller.

`assistant/snapshot` accepts an empty object and excludes memory text, grants,
ledger entries and reminder delivery internals. Its optional `chat` query
takes a registered assistant `sessionId` and 0 to 16 unique `messageIds`
(1 to 256 characters each). The owner receives only `proposals` for the
current primary assistant with `createdAt` in epoch milliseconds and
`receipts` for the requested assistant's outbound Session Orchestrator
calls. Each receipt contains `messageId`, target `sessionId`, `title`,
`status` and a `paused` flag. Missing or mismatched receipts disable
navigation. Clients without chat support continue using the empty request.
The mobile client uses the session catalog for model names and the existing
confirm and cancel commands for proposals. See the
[projection decision](../../adr/assistant-mobile-receipts.md).

`assistant/profile` takes a
non-negative `offset` and returns a total and entries with id, revision, title
and content. The phone requests these only inside the profile page, drops them
on exit or disconnect and never stores them in browser storage.

`RemoteAssistantCommandSchema` defines the closed command set. Opening returns
the primary session id for normal session attachment. Confirmation reuses the
stored proposal. Task pause, resume and cancel use desktop lifecycle checks.
A completed task is terminal and has no separate acceptance command.
One-time reminder creation uses a stable request id and an ISO timestamp with
time zone. Changes and cancellation require the current reminder revision.
Profile edits and archival require a registered assistant and the current
revision of an active global entry. Archival changes status to `reference`.
Assistant reset stays on desktop.

Mobile renders valid session references in user messages as inline chat icons
and titles using the shared session link parser. Taps select only sessions
available on the connected host. Preserve the original message, surrounding
text, code examples and invalid references without opening external URLs.

Mobile can preview up to ten recently viewed sessions, including running
sessions, in connection-local memory while reattaching. Activity, status and
streaming updates do not evict a preview. Discard it on removal, archival,
identity replacement, failed attachment or disconnection. A fresh attachment
replaces rather than merges the preview. Limit it to the last 50 messages and their
associated turn headers, including live aliases. Start attachment before
painting the cached preview. Apply active timing and waiting state together
without an intermediate working render. In ordinary conversations, showing
the loading disc must not reproject the transcript or move the visible row.
Only the new snapshot and subscription establish
active state, pending interactions and replay position.

Request:

```json
{
  "sessionId": "ses_01J...",
  "role": "controller",
  "after": { "epoch": "ep_7f", "sequence": 314 },
  "includeSnapshot": true,
  "context": {
    "requestId": "req_attach_1"
  }
}
```

Response:

```json
{
  "session": { "id": "ses_01J...", "status": "idle", "revision": 22 },
  "role": "controller",
  "replayComplete": true,
  "snapshot": {
    "cursor": { "epoch": "ep_7f", "sequence": 314 },
    "revision": 22,
    "items": [],
    "activeItems": [],
    "queuedTurns": [],
    "pendingApprovals": [],
    "pendingInputs": [],
    "hasMoreHistory": true
  }
}
```

If `after` names an epoch the Host no longer serves, or a sequence older than
the retained window, the response MUST set `replayComplete` to `false` and
include a current snapshot. The client MUST NOT present the result as a
continuous replay.

### 7.2 `events/subscribe`

Request:

```json
{
  "scope": "session",
  "sessionId": "ses_01J...",
  "after": { "epoch": "ep_7f", "sequence": 314 },
  "includeSnapshot": false,
  "context": { "requestId": "req_events_1" }
}
```

Response:

```json
{
  "subscriptionId": "sub_01J...",
  "scope": "session",
  "sessionId": "ses_01J...",
  "starting": { "epoch": "ep_7f", "sequence": 315 },
  "replayComplete": true
}
```

`scope: "host"` omits `sessionId` and subscribes to `session.created`,
`session.changed`, `session.archived`, and `host.changed` for every session
the principal may see, with its own epoch and sequence stream. Without a host
subscription a client never learns about sessions the local user creates.

The WebSocket server then sends `session/event` notifications. The HTTP server
returns an SSE stream whose `id` is `"<epoch>:<sequence>"` and whose `data` is
the `EventEnvelope`. A client MUST treat an SSE `Last-Event-ID` as `after` on
reconnect.

### 7.3 `turn/start`

Request:

```json
{
  "sessionId": "ses_01J...",
  "idempotencyKey": "turn-client-7f9c",
  "admission": "queue",
  "input": {
    "text": "Inspect the failing test and propose a fix.",
    "attachments": []
  },
  "context": {
    "requestId": "req_turn_1",
    "expectedRevision": 22
  }
}
```

Response:

```json
{
  "accepted": true,
  "turn": {
    "id": "turn_01J...",
    "sessionId": "ses_01J...",
    "status": "queued",
    "admission": "queue",
    "queuePosition": 1,
    "effectivePermissionMode": "ask",
    "idempotencyKey": "turn-client-7f9c"
  },
  "cursor": { "epoch": "ep_7f", "sequence": 315 }
}
```

The response is an admission result, not the final model response. Repeating
the same request with the same principal and idempotency key returns the same
turn. Reusing the key with different input returns `IDEMPOTENCY_CONFLICT`.

`admission` defaults to `reject_if_busy`, which returns `AGENT_BUSY` while a
turn is active, exactly like a direct local prompt. `queue` places the turn in
the Host-owned per-session queue; the Host releases queued turns in order
after the active turn's terminal event and emits `turn.queued` immediately.
The queue lives in the Host so every client, including the local desktop,
sees the same pending prompts; a client-side queue is not part of the
contract. A full queue returns `AGENT_BUSY` with `details.queueFull: true`.

The Host applies a remote permission ceiling: a turn started by a remote
principal runs under the lower of `Session.permissionMode` and the Host's
`remoteMaxPermissionMode` (default `ask`, ordered `ask` <
`accept-edits` < `auto`) unless the principal also holds `approver` and Host
policy allows approvers to use the session's own mode. The result reports the
applied value as `effectivePermissionMode`; the durable session mode is never
changed by the ceiling. A desktop device paired through the SSH bootstrap
holds `owner` and is exempt from the ceiling by default; the Host policy
`applyCeilingToPairedDevices` re-applies it
(`05-security/02-remote-control-security.md` §4.3).

### 7.4 `turn/stop`, `turn/interrupt`, and `turn/cancel`

Request:

```json
{
  "turnId": "turn_01J...",
  "reason": "user_requested",
  "context": {
    "requestId": "req_interrupt_1",
    "idempotencyKey": "interrupt-turn_01J..."
  }
}
```

The three operations share this shape and each returns the current turn state.

- `turn/stop` is the local graceful stop: the Host finishes the current
  assistant response and tool batch, then ends the turn as `completed` at the
  next boundary and releases the next queued turn. It does not cancel an
  active provider stream or running tool.
- `turn/interrupt` is the local abort: the Host stops the stream, cancels
  interruptible tools, and ends the turn as `interrupted`. Completed writes
  are never rolled back. On a queued turn it behaves as `turn/cancel`.
- `turn/cancel` removes a queued turn and marks it `canceled`; on a started
  turn it returns `CONFLICT`.
- `turn/prioritize` moves a queued turn to the head of its session's queue
  (the desktop's "send now") and emits `turn.queued` with the new position;
  it never touches the running turn, so a client that wants the entry to
  start at the next boundary also calls `turn/stop`. On a started turn it
  returns `CONFLICT`.

A late call after a terminal event is a successful no-op. None of the three
rewinds a persisted transcript.

### 7.5 `approval/respond` and `input/respond`

`approval/respond` carries an `ApprovalResponse`; `input/respond` carries an
`InputResponse` (§5.5). Both require `context.idempotencyKey` and
`context.expectedRevision`. The Host verifies the request id, session, turn,
principal role, expiry, allowed decision, permission-mode selection, and
current revision in one operation and answers with the resulting state:

```json
{
  "approvalId": "approval_01J...",
  "status": "resolved",
  "decision": "allow-session",
  "alreadyResolved": false,
  "revision": 23
}
```

A second valid response for an already-resolved request returns the stored
result with `alreadyResolved: true`; it never re-executes or reverses the
decision.

### 7.6 `session/history`

Request:

```json
{
  "sessionId": "ses_01J...",
  "beforeItemId": "item_01J...",
  "limit": 100,
  "context": { "requestId": "req_history_1" }
}
```

The response is `{ items: ItemSummary[], hasMore: boolean, nextCursor?: string,
historyTurns?: HistoryTurn[], revision: number }`, ordered oldest to newest.
`limit` is capped at 200 physical records; a page may contain fewer visible
items because of its serialized byte budget or duplicate records. Omitting
both `beforeCursor` and `beforeItemId` returns the latest page. Subsequent
requests SHOULD pass the previous `nextCursor` as `beforeCursor`; that opaque,
session-bound physical cursor also advances across empty visible pages.
`beforeItemId` remains available to older clients.

The mobile session list keeps truncated titles visible on hover and focus
instead of switching to the desktop scrolling label. Opening a chat does not
repaint the hidden list for selection changes. Returning to the list shows
the latest selected session.

With `projection: "messages"`, the mobile Host adapter requests a 256 KiB
history budget and 2,048-character tool previews without reconstructing
context usage. With `projection: "usage"` it returns `contextUsage`, an empty
item list and `hasMore: false` without reading a message page. This result
leaves the caller's pagination state intact. The counter reuses a complete,
current index with unique message IDs to find the peak top-level usage after
the latest checkpoint. Ambiguous records or pending compaction cleanup fall
back to canonical context recovery. Omitting the projection keeps
the 512 KiB history budget and inline usage. The host never extends a page
to complete a turn. `historyTurns` independently carries the
opening user request and `partialBefore` / `partialAfter` flags, so the viewer
can group partial turns without fetching their whole prefixes. Request anchors
are presentation metadata and MUST NOT advance the physical item cursor.
The host computes whole-turn steps and elapsed time from the transcript
index, including on partial pages. Steps cover top-level tools, search
rounds and intermediate replies. The final answer and child activity are
excluded. Missing or ambiguous totals fall back to a loaded-only count.
When a recovery snapshot supplies the whole-turn total, retained rows in
that turn before its persisted tail are already covered. Keep them visible
without adding their steps again. Active-only items and work after the tail
still contribute live deltas. Overlapping older pages retain the live payload
and the persisted turn identity for each matching message ID.
Mobile may retain one previously displayed thinking step when the same
streaming reply starts emitting text and the count drops by exactly one.
Scope this display-only adjustment to the session, live turn and reply, even
across selection previews, document reloads in the same tab, and recovery
snapshots. Retain at most ten session entries per transcript element (mirrored
in `sessionStorage` with IDs and step count only, never message content). A new
tool, reply or turn uses its own count. A settled turn always uses the final
metrics; this adjustment never changes the snapshot, timer or persisted totals.
Valid successful and running `UpdateProgress` receipts are excluded from
whole-turn `steps` and `toolActions` on host-core and mobile to match desktop,
while failed or malformed `UpdateProgress` calls remain counted.
When `events/subscribe` resumes a session from `after` with `replayComplete: true`,
the Host synchronously emits one ephemeral `item.delta` snapshot (`message_update`
without `stream: "delta"`, when within `maxFrameBytes`) for any active streaming
message that already received deltas, closing the attach-to-subscribe RTT gap
without buffering per-token deltas in the durable log.
Expired mobile approval and question cards automatically yield to any queued
non-expired card for the same session and offer a dismiss action when no valid
card follows. Remote and desktop session mutations (`create`, `configure`,
`fork`, `rename`, `archive`, `delete`) notify both surfaces so model and
thinking-level controls stay in sync.
The optional `toolActions` array lists distinct top-level tool categories in
first-use order across the same whole turn, even on an answer-only page.
Values follow `getToolAction`: `read`, `view-image`, `list`, `search`, `write`,
`edit`, `run`, `script`, `fetch`, `fork`, `delegate` or `use` (unknown tool).
This field never includes names, arguments or output. Search rounds in assistant
messages and intermediate replies count as steps but not tool calls. An empty
array means no top-level tools; for older hosts or ambiguous indexes the field
may be absent and clients can derive categories from loaded rows.
Mobile requests older details by cursor on demand. The attach
snapshot exposes the corresponding `historyCursor` and `historyTurns` fields.

The mobile title stays outside the message scrollport. A single vertical
pull near the start can load one older page, including when already at the
physical top. Loading floats below the title without reserving a row. A new
pull may page immediately after success; retry after failure waits two seconds.
With history exhausted, a deliberate pull at the top reconciles the current
session without a document reload. Opening a partial settled process requests
one page on demand, not on mount. Tool categories belong in expanded details,
never in the duration and step-count header. Each page uses one
`session/history` request with `projection: "messages"` and `limit: 100`. Opening a partial turn
MUST NOT recursively hydrate its prefix. Loading/error chrome and page prepends
preserve the currently visible message and its viewport offset, measured
immediately before each synchronous render rather than before the network
request. A later user gesture or session/connection change invalidates deferred
scroll correction; streamed tail growth is not prepended-history height.
Unchanged settled turns reuse their presentation without unmounting rows or
estimating offscreen heights. Hydrating a known turn's request preserves its
identity and expanded process state. Message edits, history metadata, display
settings, model labels, local calendar-day rollover and selection changes
invalidate the relevant reused presentation. Without an eligible message anchor,
height-based correction subtracts movement already applied by native anchoring.

A message with `displayTruncated` is a display preview. Its canonical transcript
content is unchanged. Viewer-authorized `session/message/read` accepts
`{ sessionId, messageId, offset?: number, limit?: number }` and returns
`{ text: string, nextOffset?: number }`. Text is a segment of display content:
ordinary messages expose their body only; tool messages expose their result
(string results are unquoted, structured results use formatted JSON), falling
back to the body when no result exists. Record metadata such as IDs, reasoning,
usage and hosted-search replay is excluded. Offsets and limits count Unicode
scalar values in that display text. The default and maximum segment size is
16,384 characters. A missing `nextOffset` marks the
end. Clients replace the visible segment when paging instead of accumulating
the whole message. The REST mapping is
`GET /v1/sessions/{sessionId}/messages/{messageId}/content`. This read-only
operation uses the same session/message scope checks as canonical detail reads.

### 7.7 `host/list` and `project/list`

`host/list` returns `HostSummary[]` and exists only behind a Gateway; a direct
Host connection returns `METHOD_NOT_FOUND`. `project/list` returns
`ProjectSummary[]` for the projects the principal may create sessions under,
so `session/create` never needs a path.

`project/delete` accepts `{ projectId }` from an owner and returns
`{ removed, sessionsRemoved }`. It removes the Host project record and its
associated session records. Implementations MUST NOT remove or modify files in
the project's directory.

## 8. Event replay and backpressure

The Host MUST retain enough durable events to cover the configured replay
window. The initial target is:

- 10,000 durable events per session or 24 hours, whichever comes first;
- ephemeral events are never retained;
- eight subscriptions per session per principal;
- sixteen connected clients per Agent Host;
- one megabyte maximum encoded event/frame; and
- a bounded per-connection send queue.

Because deltas and activity phases are ephemeral, a long streaming turn cannot
exhaust the replay window by itself; the window is consumed only by item and
lifecycle boundaries.

Where the log lives is an ownership decision, not a binding detail. In the
first implementation the durable event log is kept in Agent Host process
memory, a Host restart therefore starts a new epoch, and every reconnecting
client resynchronizes from a snapshot. Rust host-core owns SQLite exclusively
(frozen decision 12); moving the log into host-core requires its own ADR and a
schema decision, and is not implied by this specification.

The Host MAY evict old durable events after the limit. Eviction and epoch
change MUST make the cursor invalid and cause `resync.required`, never silent
loss.

WebSocket clients SHOULD send `events/ack` with the highest applied durable
sequence. The Host MAY use the acknowledgment to release transport buffers, but
it MUST NOT delete durable session state solely because a client acknowledged
an event.

When a client is too slow for the send queue, the Host MAY drop ephemeral
events first. If durable events would be lost, it MUST close the subscription
or connection with `CLIENT_TOO_SLOW` and include the last safely queued
cursor. The client reconnects with that cursor.

## 9. Server-initiated approval and input

### 9.1 WebSocket

The Host sends:

```json
{
  "jsonrpc": "2.0",
  "id": "server-request-42",
  "method": "approval/request",
  "params": {
    "approval": {
      "id": "approval_01J...",
      "sessionId": "ses_01J...",
      "turnId": "turn_01J...",
      "kind": "tool",
      "summary": "Run the selected shell command",
      "toolName": "Bash",
      "risk": "medium",
      "expiresAt": "2026-09-09T12:00:00.000Z",
      "revision": 22,
      "allowedDecisions": ["allow-once", "allow-session", "deny"]
    }
  }
}
```

The client responds to the same JSON-RPC id with an `ApprovalResponse`. The
Host then emits `approval.resolved` to every subscriber, including the local
desktop renderer, so an open confirmation card closes wherever it is shown.

### 9.2 HTTP/SSE

The Host emits an `approval.requested` SSE event. The client calls:

```text
POST /v1/approvals/{approvalId}:respond
```

with an `ApprovalResponse`. Closing the SSE stream does not approve, reject,
or cancel the approval.

### 9.3 Resolution rules

Only the Host may move an approval or input request to a terminal state. The
first valid decision wins whether it arrives as a server-request response, an
`approval/respond` call, or the local desktop card; later valid responses
return the stored result with `alreadyResolved: true`. Expiry, stale session
revision, an unknown request id, a decision outside `allowedDecisions`, or a
missing `permissionMode` on a contract approval fails closed.

Pending requests are Host state, not connection state. Host-core already owns
the pending permission table and its timer; the Agent Host exposes that table
through a `permissions.pending` read so a late-attaching client receives open
requests in its snapshot and every client sees the same resolution.

### 9.4 Relayed tool execution

A desktop paired as `owner` MAY advertise tools that execute on the desktop
(`tools/advertise`): its user-configured MCP servers and plugin tools that do
not require the session workspace. The Host merges them into that session's
catalog as relayed tools while the advertising connection lives. When the
Agent calls one, the Host runs its normal permission flow first, then sends
a server request on the advertising connection:

```json
{
  "jsonrpc": "2.0",
  "id": "server-request-77",
  "method": "tool/execute",
  "params": {
    "executionId": "exec_01J...",
    "sessionId": "ses_01J...",
    "turnId": "turn_01J...",
    "toolCallId": "call_01J...",
    "toolName": "mcp_corp_search",
    "args": { "query": "release notes" }
  }
}
```

The client executes the tool locally under its own plugin permissions and
confirmation rules and responds with `{ result, isError }` bounded by
`maxFrameBytes`, or with an error. Rules:

1. A relayed tool never runs on the Host and never receives Host secrets; the
   Host passes only the Agent's arguments, which are untrusted.
2. The Host-side permission decision, including session grants, precedes the
   relay request; the client does not re-ask the Host.
3. The request deadline is the tool's own timeout. If the advertising
   connection is gone or does not answer, the tool fails with `TOOL_FAILED`
   and the turn continues; nothing is retried on another connection.
4. Plugin tools whose manifest requires workspace or filesystem access are
   not accepted by `tools/advertise`, because they would act on the desktop's
   filesystem while the session root is on the Host.
5. Relayed results are items like any other and are audited on both sides.

## 10. Attachments

Small text and image inputs MAY be embedded in `turn/start` when their encoded
request remains below `maxPromptBytes`. Browser clients use this flow:

1. `attachment/create` returns an opaque attachment id and an upload target.
2. The client uploads bytes over an authenticated HTTPS request.
3. `attachment/complete` supplies size and SHA-256.
4. The Host verifies the bytes, stores them in session-scoped scratch or
   attachment storage, and marks the attachment `ready`.
5. `turn/start` references only the ready attachment id.

Upload targets MUST be single-purpose, size-bounded, short-lived, and scoped to
one principal and session. A remote path, `file://` URL, or arbitrary URL MUST
not be accepted as a substitute for an upload.

The opt-in trusted-LAN preview serves the upload target from the same desktop
origin and authenticates it with the paired-device HttpOnly cookie. It verifies
the declared length and SHA-256 before completion and stores the file under the
session scratch root. This development exception follows the preview's explicit
plain HTTP opt-in; a production browser profile still requires HTTPS.

Behind a Gateway the Host has no inbound port, so the upload target is served
by the Gateway and the bytes cross the Host link in bounded chunks (§11.4).
The Gateway holds them only until `attachment/complete` succeeds or the upload
expires, verifies nothing beyond size, and never inspects or persists them
further; the Host performs the hash and MIME verification.

## 11. Transport mappings

### 11.1 WebSocket JSON-RPC (`RACP-WS`, normative v1 binding)

- Endpoint: `wss://<authority>/v1/racp/ws`, or
  `wss://<gateway>/v1/hosts/{hostId}/racp/ws` behind a Gateway
- Subprotocol: `pi-racp.v1.jsonrpc`
- One UTF-8 JSON-RPC message per text frame
- Full-duplex server requests enabled
- Ping/pong heartbeat target: 30 seconds

Authentication happens on the HTTP upgrade request and never in the URL query
string. Browsers cannot set request headers on the `WebSocket` API, so the
binding defines two authentication profiles:

- **Non-browser clients** send `Authorization: Bearer <access token>` on the
  upgrade request.
- **Browser clients** rely on a cookie-backed Gateway session
  (`HttpOnly`, `Secure`, `SameSite=Lax` or stricter) plus the per-tenant
  Origin allowlist checked on the upgrade, and a CSRF token on every mutation
  sent over the socket after `connection/initialize`.

A token in the URL is rejected in both profiles.

First deployment (rollout R2): a `pi-host` binds loopback on the remote
machine and the desktop reaches it through an SSH port forward on the header
profile with a device token obtained by the SSH bootstrap pairing. Plain
`ws://` is accepted on that port only when both the bind address and the peer
address are loopback; the SSH channel provides confidentiality
(`05-security/02-remote-control-security.md` §5.1). The cookie profile ships
with the unscheduled browser milestone.

### 11.2 HTTP/JSON + SSE (`RACP-HTTP`, browser profile)

| Operation family | HTTP mapping |
|---|---|
| Capabilities | `GET /v1/capabilities` |
| List hosts (Gateway only) | `GET /v1/hosts` |
| List projects | `GET /v1/projects` |
| List sessions | `GET /v1/sessions` |
| Create session | `POST /v1/sessions` |
| Get/attach session | `GET /v1/sessions/{sessionId}` / `POST ...:attach` |
| Session history | `GET /v1/sessions/{sessionId}/history` |
| Start turn | `POST /v1/sessions/{sessionId}/turns` |
| Get turn | `GET /v1/turns/{turnId}` |
| Stop / interrupt / cancel turn | `POST /v1/turns/{turnId}:stop` / `:interrupt` / `:cancel` |
| Prioritize turn | `POST /v1/turns/{turnId}:prioritize` |
| Session event stream | `GET /v1/sessions/{sessionId}/events` |
| Host event stream | `GET /v1/events` |
| Resolve approval | `POST /v1/approvals/{approvalId}:respond` |
| Resolve input | `POST /v1/inputs/{inputId}:respond` |

The event endpoints MUST support `Last-Event-ID` with the `"<epoch>:<sequence>"`
form. Commands return JSON and never require the caller to keep a request open
for turn execution.

The same two authentication profiles apply. A browser `EventSource` cannot set
headers, so it uses the cookie session and Origin allowlist; a browser client
MAY instead consume the stream through `fetch` with header authentication, in
which case it sends `Last-Event-ID` as a request header itself and implements
its own reconnect.

The full HTTP/JSON + SSE browser binding remains deferred. The LAN preview
uses the cookie authentication profile with RACP-WS, plus a same-origin
fallback carrying the same JSON-RPC frames through `GET /v1/racp/stream` and
ordered `POST /v1/racp/stream/{streamId}/send` requests. This is not the REST
mapping above and does not create a second operation contract or claim full
HTTP/SSE parity. POST acceptance is bounded to ten seconds; replacing the
stream cancels pending sends, and uncertain frames are not automatically
replayed. Short-code pairing remains outside RACP and adds no RPC method. When
`RACP-HTTP` is scheduled, its mapping joins the conformance fixture with
`RACP-WS`.

### 11.3 gRPC (`RACP-GRPC`, reserved)

gRPC is not part of the v1 conformance surface. It is reserved for a typed
service binding if a native service client or a Gateway implementation needs
it after the semantic model has stabilized. If adopted:

- the `.proto` file is generated from the typebox source of §5, never written
  by hand, and preserves field meaning, enums, and state transitions;
- `SubscribeEvents` is a server stream, not a long-running `StartTurn` call;
- authentication, principal, idempotency, cursor, and error semantics map to
  metadata and status without changing their meaning; and
- the binding joins the same conformance fixture before it ships.

Reserving gRPC rather than requiring it keeps v1 at one interactive binding
and one browser profile; the Host link (§11.4) uses `RACP-WS` framing.

### 11.4 Host link relay profile

The multiplexed Host link belongs to the unscheduled full Gateway milestone
(D375). ADR 0302 ships a smaller single-pair relay profile: each RACP JSON frame
is wrapped in `{relay:"asterdesk.e2ee.v1",iv,data}`, where `iv` and `data` are
base64url values and `data` contains AES-256-GCM ciphertext plus its 16-byte
authentication tag. The Worker forwards the envelope unchanged and cannot
inspect or synthesize RACP messages. The full Host link is
specified here so the contract does not drift; the SSH-tunnel topology does
not use it.

The LAN and public Relay pages use the same `@asterdesk/remote-web` mobile
client; Relay changes the authenticated transport, not the UI or RACP surface.
The Worker embeds the root package version at build time and serves mobile
HTML with `Cache-Control: no-store`. Its deployment is independent of desktop
updates, so a mobile client release must also rebuild and redeploy the Worker.
The Relay deployment workflow validates shared-client and Worker changes on
pull requests, then automatically publishes the validated artifact when those
changes reach `main`. Production deployment is serialized, requires scoped
Cloudflare credentials, and checks the public HTML fingerprint against the
packaged Worker as well as the client version and no-store policy. Manual
publication is restricted to `main` in the workflow. This does
not upgrade installed desktop hosts; their capabilities still follow the
installed desktop version.

An unclaimed invitation expires after ten minutes and can be claimed only once.
Claiming creates a separate device authorization, thirty days by default or the
explicit host-provided deadline. Existing device cookies and local E2EE keys
allow reopening the page without claiming the invitation again. Legacy paired
records without a device deadline expire thirty days after `pairedAt`, falling
back to `createdAt`. Status, socket admission, disconnect handling, and cleanup
alarms use that device deadline after pairing; reconnecting never extends it.
Revocation or device expiration requires a new pairing.

An idle host WebSocket is not a RACP client. The desktop starts a fresh logical
RACP connection only when the first authenticated encrypted frame arrives.
Guest departure releases that connection without closing the host route;
reopening the phone initializes a new connection. Temporary host absence keeps
the saved device identity and uses the mobile client's existing bounded retry
path. Stale socket callbacks must not mutate the replacement connection.

The Host link is the outbound connection from an Agent Host to a Gateway. It
is not a third client binding: it multiplexes logical client connections onto
one authenticated WebSocket so that every RACP rule above applies per logical
connection.

```ts
type HostLinkFrame =
  | { link: "racp-hostlink.v1"; type: "client.open"; clientConnectionId: string; routeContext: string }
  | { link: "racp-hostlink.v1"; type: "client.message"; clientConnectionId: string; message: unknown }
  | { link: "racp-hostlink.v1"; type: "client.close"; clientConnectionId: string; reason: string }
  | { link: "racp-hostlink.v1"; type: "host.message"; clientConnectionId: string; message: unknown }
  | { link: "racp-hostlink.v1"; type: "host.close"; clientConnectionId: string; code: string }
  | { link: "racp-hostlink.v1"; type: "attachment.chunk"; uploadId: string; offset: number; last: boolean }
  | { link: "racp-hostlink.v1"; type: "link.ping" | "link.pong" }
```

Rules:

1. `client.open` carries the signed `HostRouteContext` for that client. The
   Host authorizes every operation on the logical connection from that

Mobile elapsed timing keeps distinct owners: the settled turn footer derives its
interval from top-level request, assistant, and tool timestamps, including
`toolCompletedAt` / `toolDurationMs`; child work and later manual compaction do
not extend that interval. Standalone compaction never overwrites the settled
turn footer. Foreground compaction clears any earlier output-end candidate so
an eventual turn terminal does not truncate its elapsed interval. Its header
clock uses the compaction item's creation time, restored on attach, without
restarting an active turn's clock. Background compaction does not affect it.
Disabled question cards explain whether the request expired, the connection is
offline, or submission is pending; this does not relax request validity checks.
   context alone; the link's own mTLS identity authenticates the Gateway, not
   any user.
2. Each logical connection has its own `connection/initialize`, subscriptions,
   server-request id space, and send queue. A server-initiated request is
   addressed to a `clientConnectionId`; the Gateway relays it on the matching
   client connection and relays the response back on the same logical
   connection, which satisfies §4.3.
3. The Gateway MUST NOT renumber, reorder, coalesce, or re-key anything inside
   `message`. It MAY drop ephemeral events for a slow client; it MUST close
   that logical connection with `CLIENT_TOO_SLOW` rather than drop a durable
   event.
4. `attachment.chunk` frames are followed by one binary WebSocket frame of at
   most 256 KiB and are the only binary payload permitted on the link.
5. Loss of the link closes every logical connection with a resumable cursor.
   The Host reconnects with bounded exponential backoff; local turns continue
   throughout.

## 12. Limits and deadlines

The initial target limits are:

| Limit | Target |
|---|---:|
| JSON request or event frame | 1 MiB |
| Prompt payload | 256 KiB |
| Attachment | 50 MiB |
| Host link attachment chunk | 256 KiB |
| Durable session event replay | 10,000 events or 24 hours |
| Ephemeral events | Not retained |
| Queued turns per session | 8 |
| Concurrent subscriptions per connection | 8 |
| Connected clients per Agent Host | 16 |
| `connection/initialize` deadline | 10 seconds |
| Read/metadata operation deadline | 15 seconds |
| `turn/start` admission deadline | 5 seconds |
| Approval lifetime, local default | 120 seconds, then deny |
| Approval lifetime, remote policy | 30 minutes by default while a remote subscriber is attached; Host-configured, bounded, advertised as `approvalLifetimeMs` |
| Heartbeat interval | 30 seconds |
| Terminal output replay ring | 128 KiB per terminal |
| Open terminals per session | 2 |
| Relayed tool execution deadline | The tool's own timeout |

The Host MAY advertise stricter limits. It MUST return a structured limit
error rather than truncating a command silently.

The issuing Host owns the absolute approval deadline. `permissions.request`
and `permissions.pending` use the same `expiresAt` (120 seconds then deny
for host-core). Plan/Goal uses the durable proposal deadline, even after the
submitting turn ends. The remote approval policy (D375) is a fallback for
requests without an explicit deadline, not an extension of an existing one.
Neither subscription nor reconnect restarts a countdown.

## 13. Errors

Every failed operation returns a JSON-RPC error or HTTP status with this
semantic payload:

```ts
type RemoteError = {
  code: string
  message: string
  retriable: boolean
  traceId: string
  details?: unknown
}
```

Initial RACP codes are:

| Code | Retriable | Meaning |
|---|---:|---|
| `UNAUTHORIZED` | no | Missing, expired, or invalid credential |
| `FORBIDDEN` | no | Principal lacks the operation or session scope |
| `PROTOCOL_MISMATCH` | no | Unsupported major version or required capability |
| `INVALID_ARGUMENT` | no | Request schema or field value invalid |
| `NOT_FOUND` | no | Host, project, session, turn, approval, input, or attachment missing |
| `AGENT_UNAVAILABLE` | yes | Host or runtime is offline |
| `AGENT_BUSY` | no | Session cannot admit the turn under the requested admission mode, or the queue is full |
| `CONFLICT` | yes | Expected revision is stale or the turn is no longer in the required state |
| `IDEMPOTENCY_CONFLICT` | no | Same key was reused with different input |
| `CURSOR_EXPIRED` | no | Epoch changed or the replay window no longer contains the cursor |
| `CLIENT_TOO_SLOW` | yes | Bounded event queue was exceeded |
| `APPROVAL_EXPIRED` | no | Approval is no longer executable; maps from `PERMISSION_TIMEOUT` and `PLAN_APPROVAL_TIMEOUT` |
| `APPROVAL_STALE` | no | Approval response targets an old revision |
| `PAYLOAD_TOO_LARGE` | no | Request, event, or attachment exceeds a limit |
| `RATE_LIMITED` | yes | Principal, session, or host quota exceeded |
| `PAIRING_FAILED` | no | The pairing token is unknown or was already exchanged |
| `PAIRING_TOKEN_EXPIRED` | no | The pairing token's bootstrap window passed |
| `CAPABILITY_UNAVAILABLE` | no | The Host does not advertise the capability the operation needs |
| `REMOTE_PATH_NOT_FOUND` | no | A Host-side path does not exist |
| `REMOTE_PATH_FORBIDDEN` | no | A Host-side path is outside what the principal may reach |
| `INTERNAL` | maybe | Unexpected failure with a trace id |

Implementations MUST map these codes into the shared `AppError` vocabulary
before adding them to production code. The same error code MUST mean the same
thing across all bindings.

## 14. Compatibility and conformance

1. New fields are additive. Existing field names and enum meanings are never
   reused.
2. Clients ignore unknown response fields and preserve unknown event kinds for
   diagnostics.
3. A server advertises optional capabilities before a client uses them.
4. A server never changes a terminal turn, approval, or input request back to
   an active state.
5. The typebox schemas in `packages/shared` are the single source of the
   contract. JSON Schema fixtures, documentation tables, and any Protobuf file
   are generated from them; a hand-maintained second contract is a defect.
6. A binding conformance suite runs the same command/event trace through
   every shipped binding. `RACP-WS` is the reference binding; `RACP-HTTP`
   joins before a browser client ships; a reserved binding joins before it
   ships.
7. Conformance covers duplicate mutations, cursor replay, epoch change, cursor
   expiry, queued-turn ordering, approval decisions including `allow-session`
   and permission-mode selection, approval expiry, slow clients,
   authorization, the remote permission ceiling, relayed tool execution,
   terminal streaming, queue restoration after a restart, attachment hashes,
   and host restart recovery.
8. The client treats a new major protocol version as incompatible unless an
   explicit compatibility adapter is selected.

## 14a. RACP-WS binding implementation notes (D448)

`packages/racp` is the reference implementation of the `RACP-WS` binding.
Beyond the rules above it fixes these wire details:

- `connection/initialize` answers with `server.hostId`, the Host's stable
  identity minted at first start; a client keys its Host records by it, never
  by hostname, address, or path.
- The client sends `notifications/initialized` after the initialization
  result; the Host closes a connection that has not initialized within the
  §12 deadline.
- A JSON-RPC error carries the `RemoteError` under `error.data`; the numeric
  `error.code` is `-32601` for `METHOD_NOT_FOUND`, `-32602` for
  `INVALID_ARGUMENT`, and `-32000` otherwise.
- When the Host closes one subscription (`CLIENT_TOO_SLOW`) it sends the
  `events/closed` notification with the subscription id, the `RemoteError`,
  and the last safely delivered cursor; the connection stays open.
- Terminal events are connection-local and are never entered into the
  session's durable log; their `epoch` is the session's and
  `terminal.changed` carries the current sequence without allocating one.
- Device tokens are `pdt1.`-prefixed and pairing tokens `ppt1.`-prefixed;
  both are presented as `Authorization: Bearer` on the upgrade, stored
  hashed (SHA-256) on the Host, and never accepted from a URL.
- Reconnect never re-sends an in-flight request: the pending calls of the
  dropped connection fail with `HOST_DISCONNECTED`, and a caller that retries
  presents the same idempotency key.

## 15. Amendment history

D374 (2026-09-10) revised the D373 draft before implementation:

- approval and input decisions became a superset of the local
  `allow-once` / `allow-session` / `deny`, `approve` / `reject` plus
  permission mode, and asktool answer contracts;
- cursors gained an `epoch`; deltas and activity phases became ephemeral and
  left the replay window; the first log lives in Host memory;
- envelopes gained `parentToolCallId` / `agentName` and carry the shared
  `AgentEvent`; the local-to-RACP mapping table and the
  `turn.completed` = `agent_end` rule were added;
- `host/list`, `project/list`, `session/history`, host-scope subscriptions,
  `turn/stop`, `turn/cancel`, the Host-owned turn queue, and the deferred
  operation list were added; `turn/interrupt` became the immediate abort;
- `RACP-WS` became the only normative v1 binding, `RACP-HTTP` the browser
  profile, `RACP-GRPC` reserved; typebox became the single IDL;
- browser authentication profiles, the Host link relay profile, the remote
  permission ceiling, and the remote approval lifetime policy were defined;
- `replayComplete`, a single `revision`, `ItemSummary`, and the
  `APPROVAL_EXPIRED` mapping replaced the inconsistent draft names.

D375 (2026-09-10) re-sequenced the deployments and extended the catalog:

- the remote-host profile (§6.2) with `session/configure`, `session/fork`,
  `session/rename`, `session/delete`, `session/compact`, `workspace/list`,
  `workspace/read`, and `workspace/diff`, advertised as `remoteHostProfile`;
- the SSH-tunnel deployment of `RACP-WS` with the loopback rule and the
  ceiling exemption for SSH-paired owner devices;
- `RACP-HTTP`, the cookie profile, and the Host link marked as belonging to
  unscheduled milestones;
- `terminal/open`, `terminal/input`, `terminal/resize`, `terminal/close`, the
  `terminal.changed` / `terminal.output` kinds, `tools/advertise`, the
  `tool/execute` server request (§9.4), and `turn/prioritize` for the
  desktop's "send now", all in the same milestone; and
- queued turns persisted by host-core and held after a restart, the
  30-minute default approval lifetime for remote subscribers, and the
  `applyCeilingToPairedDevices` policy.

### LAN composer predictions and appearance

An optional `predictionTurnId` (1–256 characters) on `session/get` requests
the bundled Tab predictor's suggestion for that exact session and turn.
Only paired controllers and owners can receive `prediction`. A string is
plain draft text, null means eligible but unavailable, and omission ends
the lookup. Clients must tolerate older hosts without this field. Reads
never start inference. No prediction is added to history or event replay.

After a live turn completes, the phone checks for up to five responses
while the same empty composer is selected. Tap or plain Tab fills the
draft without sending. Escape or dismiss hides the suggestion. Input,
composition, attachments, another turn, disconnection or a session switch
invalidate pending reads. Visible suggestions expire after one minute.

Appearance stays browser-local by default. Desktop follow resolves the
`appearance/get` theme on refresh. Known glass themes use local styles,
light and dark use their native palettes, and other values use the browser
color scheme. The client never loads desktop theme code or assets.
