# 01. IPC Protocol

Manual-continuation confirmation returns the persisted adopted-message projection,
including repository-owned timestamps. Repeating the same confirmation returns
the same message; initial response timing cannot differ from a durable retry.

### Local expert confirmation

Under `asterdesk/session/experts/confirmation/`, `get` takes `{ sessionId }`
and returns `{ card }` (nullable). `resolve` takes `{ sessionId, confirmationId,
actionId, note? }`; `dismiss` takes `{ sessionId, confirmationId }` for an
interrupted card. Both return `{ ok: true }`. `changed` pushes `{ sessionId,
card }`. Discard stale reads after a push or session change. Pending replies
require a matching live waiter in Main. No renderer operation creates a card,
selects a candidate or grants permission.

### Optional local displacement recording

`asterdesk/log/scrollDiagnostics` returns `{ enabled }` with no payload. It accepts
bounded geometry batches only when launched with `--scroll-diagnostics`, returning
boolean acceptance. Main allowlists geometry, fixed event tags and UUID session /
message identifiers, bounds queued writes, and never forwards records externally.
Main also passes the launch-only opt-in through preload as the synchronous
`piDesktop.scrollDiagnosticsEnabled` boolean. The visible transcript registers
its recorder before scroll positioning layout effects: `start` is measured
synchronously, followed by `first-frame` and bounded resize/mutation/frame
samples. Recording must not wait for the asynchronous enabled query. Main still
checks the launch flag independently before accepting any batch.
The old `asterdesk/log/performanceDiagnostics` internal endpoint is retired.

## 1. Goal

Define a stable contract between the renderer and main.

Principles:

1. All capabilities go through the preload allowlist
2. Requests/responses are typed
3. Long-running tasks use event streams, not a single oversized response
4. Errors must have a code + message

## 2. API Groups

| Domain | Description |
|---|---|
| `app` | App info, health checks |
| `agent` | Conversation, queued-send stop/abort, status, and interactive asktool resolution |
| `plan` | Plan proposal listing, resolution, and change events |
| `session` | Session CRUD / history / title metadata and summarization |
| `session collaboration` | Read-only bounded collaboration status for sidebar projections; mutation stays in the reviewed plugin gateway |
| `settings` | Config read/write |
| `secrets` | Secret write/delete/exists (never return plaintext to UI logs) |
| `project` | Workspace selection, logical project groups, and query |
| `tool` | Permission confirmation callback |
| `shell` | Host shell catalog and persisted default shell |
| `log` | Diagnostics that the frontend can display |
| `plugin` | Plugin install/enable-disable/query/permissions |
| `pluginLauncher` | Launcher-window-only local application discovery and opening |
| `commandPalette` | Command palette search and execution |
| `workspace` | Workspace selection and legacy working-tree diagnostics |
| `browser` | Work panel embedded preview navigation/bounds/visibility + state events |
| `fs` | Work panel workspace file listing/reading/reveal, chat file-reference completion against the project, session scratch, and attachment roots, plus user-initiated open with the OS default handler (read-only) |
| `window` | Frameless window state, controls, and compatibility work-panel geometry channels |
| `menu` | Allowlisted application-menu commands and native editing/window actions |
| `notification` | Durable inbox list/read/clear and new/activated events |
| `stats` | Completed-turn token history (host RPC; dashboard is plugin-owned) |

## 3. Channel Conventions

### Launcher local applications

- `asterdesk/pluginLauncher/apps` returns `{ apps: LauncherAppEntry[] }`.
  Each entry contains `id`, `name`, `source` and optional `executableName` and
  bounded `iconDataUrl`. Paths and launch arguments never cross this boundary.
- `asterdesk/pluginLauncher/openApp` accepts exactly `{ appId: string }`, resolves
  the opaque ID against Main's discovered catalog, and returns `{ ok: true }`
  inside the standard result envelope after the OS accepts the launch.
- Both are event-only handlers restricted to the current launcher window's
  top-level frame. Other windows, subframes, plugins and remote/internal invokes
  cannot enumerate or launch applications. Discovery revalidates the owning
  frame after asynchronous work. Malformed requests fail with `INVALID_ARGUMENT`;
  unauthorized senders fail with `PERMISSION_DENIED`; discovery and launch errors
  remain observable. No channel accepts a renderer-supplied path or arguments.

```text
invoke: asterdesk/<domain>/<action>
event: asterdesk/<domain>/event/<name>
```

Examples:

- `asterdesk/agent/prompt`
- `asterdesk/agent/steer`
- `asterdesk/agent/stop`
- `asterdesk/agent/abort`
- `asterdesk/agent/event/message`
- `asterdesk/agent/askTool/resolve`
- `asterdesk/session/list`
- `asterdesk/session/summarizeTitle`
- `asterdesk/project/open`
- `asterdesk/project/pickFolders`
- `asterdesk/project/clone`
- `asterdesk/project/cloneCheckout`
- `asterdesk/project/openFolder`
- `asterdesk/project-group/list`
- `asterdesk/project-group/create`
- `asterdesk/project-group/rename`
- `asterdesk/project-group/update`
- `asterdesk/project-group/memory/get` / `save`
- `asterdesk/project-group/instructions/get` / `save`
- `asterdesk/session/getScratchPath`
- `asterdesk/session/openScratchPath`
- `asterdesk/session/collaboration`
- `asterdesk/session/collaboration/links`

## 3.1 Logical project groups

A project group is the ChatGPT-style project container used by the renderer.
The host owns its id, display name, ordered roots, primary root, shared memory,
and shared instructions. The first selected root is primary.

```ts
type ProjectGroupRoot = { path: string; name: string; position: number };
type ProjectGroupRecord = {
  id: string;
  name: string;
  primaryPath: string;
  roots: ProjectGroupRoot[];
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  lastOpenedAt: number;
  legacy?: boolean;
};
```

`project-group/create` is additive and does not change the active workspace.
`project-group/list` returns one row per logical group; old path projects are
returned as `legacy` single-root groups. Group memory and instructions are
shared by all sessions whose primary path belongs to the group. The primary
path is the default builtin-tool workspace. The runtime advertises all registered
roots; an absolute path under an additional root is canonicalized and executed
against that root, while arbitrary external paths still require the ordinary
permission flow.

## 4. Common Response Envelope

```ts
type Result<T> =
 | { ok: true; data: T }
 | { ok: false; error: AppError };

type AppError = {
 code: string;
 message: string;
 details?: unknown;
 retriable?: boolean;
};
```

## 5. Agent API

### 5.1 prompt

```ts
type AgentPromptRequest = {
 sessionId: string;
 content: string;
 /** Host-owned collaboration delivery; its ledger supplies content and provenance. */
 sessionMessageId?: string;
 attachments?: AgentPromptAttachment[];
 /** Truncate durable transcript to N leading messages before append (regenerate). */
 truncateBefore?: number;
 /** Renderer snapshot used to close the prompt-to-completion notification race. */
 viewingSessionId?: string | null;
};

type AgentPromptAttachment = {
 path: string;
 name: string;
 kind: "image" | "file";
 mimeType?: string;
 size?: number;
};

type AgentPromptResponse = {
 accepted: boolean;
 turnId: string;
};
```

For Desktop sessions, a paused or timed-out drain of earlier messages rejects
prompt admission with `APP_DEGRADED` and `details.sessionPersistencePending`
set to `true`. The composer retracts the optimistic echo, keeps the draft and
shows a localized retry notice. This refusal adds no assistant error row.
Other storage failures retain their separate diagnostics.

Slash template expansion (D123): when `content` starts with `/name` and the
name matches a loaded pi prompt template, the main-process handler expands
the invocation (`parseCommandArgs` + `substituteArgs`) before persisting.
The persisted user message stores `content = expanded text` plus an optional
`command: string` field carrying the typed invocation for transcript
display. Reseed replays `content`, so the agent context is identical across
restarts. Builtin/plugin slash aliases never reach this channel — the
renderer executes them locally. Unknown `/foo` passes through as literal
content. Ordinary `@path` tokens are not transformed anywhere in the pipeline
(D124). Composer-owned pasted file references travel separately in
`attachments`; they are validated and prepared by Electron main at dispatch,
so a pasted image does not depend on the model being able to interpret a path
token.

Prompt execution resolves `mode`, `providerId`, `modelId`, and `thinkingLevel`
from the durable session record and snapshots the effective command shell ID and
dialect for Bash.
The renderer changes those values through
`asterdesk/session/configure` while the session is idle:

```ts
type ThinkingLevel =
  | "off" | "minimal" | "low" | "medium"
  | "high" | "xhigh" | "max";
type SessionThinkingLevel = ThinkingLevel | "omit";

type SessionConfigureRequest = {
  id: string;
  mode: "plan" | "goal" | "agent";
  providerId?: string;
  modelId?: string;
  thinkingLevel: SessionThinkingLevel;
};
```

`session/configure` is accepted only while the session is idle. Mode, provider,
model, permission, and shell-default changes are rejected while a turn or a
Plan/Goal `pending`/`queued`/`running` record exists. The renderer may keep these
controls editable during a turn, but it queues the latest full configuration
locally and invokes this channel only after the terminal event; the running
turn never observes that optimistic next-turn choice.

Only a changed effective global `defaultCommandShell` is idle-only across all
affected sessions: any active turn or pending/queued/running Plan/Goal work blocks
that shell change, while an omitted or idempotent shell field does not.

`attachments` is an additive prompt field. The renderer sends metadata and a
source path only; it never sends binary data. Electron main validates the path
against the session scratch/project roots, persists image bytes in the
content-addressed attachment store, and derives the effective model transport
from the published model record plus the exact binding's `supportsImages`
override. An absent or `null` override follows the published image capability;
`true` enables and `false` disables image input for that configured model.
Eligible images become transient pi-ai image blocks when the effective
capability is enabled. Unknown/custom models without an explicit override,
non-vision models, and images above the 10 MB inline bound receive a safe
`@path` fallback.
Main uses streamed hashing and file copying for images above that bound, and the
sidecar uses the same bounded-read rule when rebuilding history. The durable
user message stores `content` plus attachment metadata/ref, never base64.
Invalid attachment paths fail with `PATH_OUTSIDE_WORKSPACE`.

Regenerate history (D109) also uses session channels:

- `asterdesk/session/saveRevision`
- `asterdesk/session/listRevisions`
- `asterdesk/session/activateRevision`

Root user turns may include `revisionRootId`, `revisionCount`, and
`activeRevision`. Activating a revision replaces the live tail with
`prefix + archived branch` and disposes the session agent.
The sidecar receives only the prepared attachment subset needed for the
current turn. On a vision runtime, persisted image refs are hydrated from the
session-bound attachment/scratch roots when history is rebuilt; oversized or
unavailable images remain path fallbacks. This keeps renderer, main, sidecar, the models.dev catalog, and host
persistence on one capability-aware contract.

### 5.1a Steer an active turn

`asterdesk/agent/steer` accepts `AgentSteerRequest`:

```ts
type AgentSteerRequest = {
 sessionId: string;
 expectedTurnId: string;
 content: string;
 messageId?: string;
 attachments?: AgentPromptAttachment[];
};
```

It returns `{ accepted: true, turnId }` for the existing turn. Main checks its
active durable turn, asks the existing sidecar runtime for the active project's
attachment roots and model image capability, then applies the ordinary bounded
attachment preparation. The sidecar revalidates `expectedTurnId` after that IO.
A missing, ended, stopping, or mismatched turn, or a pending plan/goal approval,
fails with `TURN_NOT_FOUND`; it never falls back to starting or queueing a turn.
An empty payload fails with `INVALID_ARGUMENT`.

The internal `agent.steeringContext` and `agent.steer` methods use only an
existing runtime. They do not run launch configuration, `runtimeFor`, or
`session.beginTurn`. Steering cannot change the active model, permission mode,
workspace, or approved execution. Slash text is literal input on this channel.

Accepted input is echoed as ordinary user message events with the current
`turnId`, main-prepared attachment refs, and `UiMessage.steering: true`. This
persisted marker protects accepted input from Smart Stop after renderer reload.
A native Pi `message_end` may additionally carry the optional additive
`replacesMessageId`: the provisional streaming row id whose durable SDK entry
this event publishes. The renderer re-keys exactly that row (active, cache,
retained) and a generic event without the field leaves every other
row untouched. The field adds no event kind, RACP kind, or storage change.
A user `message_end` can additionally
carry `precedingAssistant`, a streaming snapshot that reserves the reply's
position before the input is persisted. Main writes both through its replayable
outbox; the host replaces only that provisional assistant row with its terminal
snapshot, preserving its id, sequence and owning turn. No image bytes enter the
durable message. This is an additive desktop channel and event field; it does
not change RACP, the host RPC version, or the storage schema. See ADR active-turn-steering.

### 5.2 stop at the next turn boundary

```ts
type AgentStopRequest = {
 sessionId: string;
 turnId?: string;
};

type AgentStopResponse = {
 requested: boolean;
};
```

`asterdesk/agent/stop` requests a graceful stop for the active runtime. The
sidecar evaluates the one-shot request after the current assistant response and
completed tool batch, at the same boundary where it would otherwise start the
next model request. The current durable turn then emits `agent_end` and is
finalized as `completed`; the request does not abort the provider stream,
cancel running tools, or open a second concurrent turn. An idle session returns
`requested: false`.

The renderer owns the removable, in-memory queued-prompt list per session. It
calls this channel only for a queued item's **Send now** action and releases
that item through the ordinary `agent/prompt` flow after the terminal event.

### 5.3 abort

```ts
type AgentAbortRequest = {
 sessionId: string;
 turnId?: string;
};
```

The abort request and response carry no Composer draft or file-reference data.
If renderer smart Stop undoes an unanswered user turn, restoration comes from
the renderer's session/turn-scoped pre-serialization snapshot; the existing
transcript rewrite removes the sent row without changing protocol version. That
rewrite is computed from the full durable transcript (`session.get` without a
window) merged with the live rows, never from the renderer's paged,
display-capped window, and it is re-evaluated on that merge: a reply row that
landed between the abort and the read turns the undo into a settle (D299). A
Stop that finds a started reply settles it in renderer memory only (streaming
assistant → `aborted`, running tools → error) and performs no transcript
rewrite; the durable copy is the runtime's own aborted final row or, if that
never arrives, the host's promoted in-flight checkpoint.

### 5.4 compact (protocol v10)

```ts
type AgentCompactRequest = { sessionId: string };
type AgentCompactResponse = { accepted: boolean };
```

Internal sidecar RPC `agent.predictNextMessage` takes `{sessionId, turnId, prompt?}`
and returns `{text}`. It samples only on the existing session worker. Abstention
or stale/missing snapshots yield empty text. No tools execute, no turn events
are emitted, and no renderer RPC is exposed.

The main-window-only `pluginComposerActiveSession` invoke may request
`restorePrediction: true`. Only a positive response for that same visible
session authorizes restoring its local line. The internal offer event uses
`expiresAt: null` only for the authorized bundled predictor; ordinary plugin
offers retain numeric deadlines.

`asterdesk/agent/compact` creates a model-context checkpoint for an idle
session. It is available even when automatic context protection is disabled.
Missing provider/session configuration fails through the normal `AppError`
envelope; an active turn or compaction returns `AGENT_BUSY`.

### 5.5 Plan and Goal checkpoint approval

Contract approval is separate from a tool permission. Plan and Goal share this
whole surface; `kind` is the only discriminator (**D198**). The renderer receives
the
host-written artifact metadata from the same Agent and resolves it through
typed preload IPC; it never changes the session mode optimistically. Contract
entry
and submission remain Agent/host operations, not renderer preload methods.

Checkpoint review uses the built-in read-only file tab, not the editable plugin
view. Exact `.pi/plan/<name>.md` and `.pi/goal/<name>.md` reads with a session ID
resolve against that session's persisted project root, or its host-owned scratch
root when projectless. The selected window project is not a fallback. Unknown
sessions and unavailable roots fail closed; existing file-containment checks
still apply. Other file references retain their existing resolution behavior.

Host-owned `plans.changed` notifications and successful `plans.resolve`
responses synchronize the Agent Host's queue gate before completion is exposed
to callers. Rejection returns to `planning` without granting execution rights;
a queued message can then start another planning turn. Delayed runtime status
or a resolution for an older proposal must not reinstate a rejected proposal or
unlock a replacement. Failed resolutions leave the pending gate intact, and
approval keeps execution dispatch separate from ordinary queued input.

```ts
type PlanningState = "inactive" | "planning" | "awaiting_approval";

type ProposalKind = "plan" | "goal";

type GlobalPermissionMode = "ask" | "accept-edits" | "auto";

type PlanApprovalAction = "approve" | "reject";

type PlanProposalStatus =
  | "pending" | "approved" | "rejected"
  | "expired" | "interrupted";

type PlanExecutionState =
  | "queued" | "running" | "completed" | "interrupted";

// Same shape for SubmitPlan and SubmitGoal; the tool name selects the kind.
type SubmitPlanInput = {
  title: string;
  markdown: string;
  question: string;
};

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
  // Legacy rows written before the discriminator existed read back as `plan`.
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
  kind: ProposalKind;
  plan: string;
  title: string;
  question: string;
  artifact: PlanArtifact;
  targetPermissionMode: GlobalPermissionMode;
  state: PlanExecutionState;
};

type PlanningStateEvent = {
  sessionId: string;
  state: PlanningState;
  // Absent only for `inactive` transitions that carry no proposal.
  kind?: ProposalKind;
  proposalId?: string;
  title?: string;
  markdown?: string;
  question?: string;
  artifact?: PlanArtifact;
  version?: number;
  plan?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  executionId?: string;
  executionState?: PlanExecutionState;
  proposal?: PlanProposal;
};

type PlansPendingResult = {
  plans: PlanProposal[];
  state?: PlanningState;
  // The contract being negotiated, for mode chip and approval copy.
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

Preload methods:

- `asterdesk/plans/pending({ sessionId? }) -> PlansPendingResult`
- `asterdesk/plans/resolve(PlanResolveRequest) -> PlanResolutionResult`
- `asterdesk/plans/resumeTask(PlanTaskActionRequest) -> PlanTaskActionResult`
- `asterdesk/plans/cancelTask(PlanTaskActionRequest) -> PlanTaskActionResult`

```ts
type PlanTaskSlot = {
  id: string;
  sessionId: string;
  kind: "plan" | "goal";
  phase: "planning" | "awaiting_approval" | "queued" | "running" | "interrupted";
  version: number;
  proposalId?: string;
  executionId?: string;
};
type PlanTaskActionRequest = { sessionId: string; taskId: string; version: number };
type PlanTaskActionResult = {
  ok: boolean;
  taskSlot: PlanTaskSlot | null;
  execution?: PlanExecution;
};
```

`PlansPendingResult` and `PlanningStateEvent` additionally carry optional
`taskSlot: PlanTaskSlot | null`. Null clears ownership; omission does not clear an
existing projection. Host notifications are the sole event source. Continue and
Cancel require the matching task ID/version and an idle parent session. Main
serializes actions with normal turn admission, then dispatches a returned queued
execution through its existing dispatcher after releasing the action lock.
The dispatcher rechecks the durable claim. Stop can interrupt queued work
before dispatch; Cancel can then release the idle task without starting it.
Background delegates are not counted as parent turns and are not stopped by
task cancellation.

Electron forwards each host `plans.changed` notification unchanged to the
renderer through the stable shared `IPC.event.plansChanged` channel
(`asterdesk/plans/event/changed`). This is the Plan/Goal change event surface;
the
renderer does not receive contract approval transitions as AgentEvent variants.
`plans.pending` keeps `plans` limited to currently pending approval rows and,
when a `sessionId` is supplied, returns the latest durable proposal separately
as `checkpoint`. The renderer uses that checkpoint to restore an approved
queued/running Goal status after a session switch or renderer reload without
treating it as another approval gate.

For `approve`, host-core and Electron require an explicit
`targetPermissionMode`; Electron never fills it from stored settings. The
renderer initializes each approval to Ask, which remains the product default,
and the host does not persist the selection as the next approval default.
`reject` carries no permission mode.
Responses with a wrong proposal, session, turn, tool-call, version, or expired
host-owned deadline fail with a stable Plan/Goal approval error. There is no
request-changes action.

### 5.5 getStatus

```ts
type AgentActivityAgent = {
  name: string;
  lastPhase?: "waiting-model" | "thinking" | "tool";
  lastToolName?: string;
};

type AgentActivity =
 | { phase: "starting"; since: number }
 | { phase: "waiting-model"; since: number }
 | { phase: "preparing"; since: number }
 | { phase: "compacting"; since: number;
     reason: "manual" | "threshold" | "overflow" }
 | { phase: "recovering"; since: number }
 | { phase: "retrying"; since: number; attempt: number;
     retryDelayMs?: number; error?: AgentActivityError }
 | { phase: "waiting-subagents"; since: number; subagentCount: number;
     agents?: AgentActivityAgent[] };

type AgentStatus = {
 sessionId: string;
 isRunning: boolean;
 currentTurnId?: string;
 modelId?: string;
 pendingToolConfirmations: number;
 activity?: AgentActivity;
};
```

### 5.6 Turn queue (D375 / D386)

The Host owns the per-session prompt queue; the renderer mirrors it. A
Send-while-running pushes through `asterdesk/agent/queue/push` and the
headless Agent Host module admits, orders, and drains the durable entries
(`turn_queue`, schema v18). Every change is fanned out as
`asterdesk/agent/event/queueChanged`.

```ts
type AgentQueuePushRequest = {
  sessionId: string;
  content: string;
  attachments?: AgentPromptAttachment[];
  idempotencyKey?: string;
};

type QueuedTurnSummary = {
  id: string;         // the RACP turn id, stable from admission
  sessionId: string;
  content: string;
  attachments?: AgentPromptAttachment[];
  position: number;   // 1-based queue position
  priority?: number;  // set only for a promoted entry; the click order
  createdAt: string;
};

// asterdesk/agent/queue/push       -> QueuedTurnSummary
// asterdesk/agent/queue/list       -> { entries: QueuedTurnSummary[] }
// asterdesk/agent/queue/remove     -> { ok: true }   (turnId)
// asterdesk/agent/queue/prioritize -> { ok: true }   (turnId; "send now")
// asterdesk/agent/queue/reorder    -> { moved: boolean } (turnId, direction)
// asterdesk/agent/event/queueChanged -> { sessionId, entries }
```

`push` returns `AGENT_BUSY` with `queueFull` once a session holds eight
entries and `IDEMPOTENCY_CONFLICT` when a key is reused with other input.
`entries` arrive in delivery order: promoted entries first in ascending
`priority` (the order they were promoted), then every remaining entry by
`position`. `prioritize` appends an entry to the end of that priority block
without touching the running turn, refuses an entry that already carries a
priority with `CONFLICT`, and refuses a turn that is no longer queued. The
renderer's "send now" then requests a graceful stop so the entry starts at
the next boundary. `reorder` swaps one non-promoted entry with its adjacent
non-promoted neighbour and reports `moved: false` for a promoted entry, a
missing entry, or a block/queue edge; a promoted entry is never a neighbour.
`remove` cancels an entry that has not started. A restored queue stays held
until the desktop attaches as the owner, so a reboot never starts work
unattended.

The promoted block is delivered as adjacent messages rather than as separate
turns: the first promoted entry starts the turn at the boundary and every later
promoted entry is injected into that same turn through the steering channel
(`asterdesk/agent/steer` with the running turn's id), so the transcript shows
the user rows one after another and the model answers once. An injected entry
leaves the queue and its own turn is canceled because it never runs on its own.
An entry the runtime refuses to accept stays queued and leaves at the next
boundary as its own turn.

The queue's delivery contract is frozen by ADR 0265. A turn's own settlement is
authoritative for the queue: the terminal event can be dropped (a terminal event
naming a turn Main no longer owns never reaches the module) or never emitted, so
the settlement closes the turn inside the module and releases the queue the turn
was holding.

### 5.7 Session collaboration projection

The renderer has one read-only Electron channel for the sidebar hover card:

`asterdesk/session/collaboration/links` accepts only `{ sessionIds: string[] }`
(0–500 IDs; 1–256 Unicode code points each, no surrounding whitespace or
control characters). Main rejects native Pi IDs and routes only to the local
`session.collaboration.links` method. The result contains only
`{ links: Array<{ sessionId: string; creatorSessionId: string }> }`.

```ts
// asterdesk/session/collaboration({ sessionId }) -> SessionCollaborationSummary
type SessionCollaborationSummary = {
  sessionId: string;
  title: string;
  status: "idle" | "waiting_permission" |
    "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  observedAt: string;
  modelKey?: string;
  providerName?: string;
  modelName?: string;
  createdBySession?: { sessionId: string; title: string; available?: boolean };
  createdSessions?: Array<{ sessionId: string; title: string; available?: boolean }>;
  currentTask?: {
    messageId: string;
    senderSession: { sessionId: string; title: string; available?: boolean };
    text: string;
    status: string;
    turnId?: string;
    createdAt: string;
  };
  result?: { messageId: string; turnId?: string; status: string; text?: string; error?: string };
  recentExchanges: Array<{
    messageId: string;
    direction: "incoming" | "outgoing";
    peer: { sessionId: string; title: string; available?: boolean };
    kind: "task" | "message" | "completion";
    status: string;
    preview: string;
    createdAt: string;
  }>;
};
```

`available` is `false` when the referenced session was deleted or is otherwise
absent; the host then also falls back to the Session ID as the title. The
renderer renders an unavailable reference as text rather than a
keyboard-focusable navigation control, and activating a reference whose session
no longer exists reports a visible error instead of committing an empty
selection. Independently created sessions never receive a fabricated creator
reference. `session_collaboration_messages.source_session_id` intentionally has
no foreign key, so a delivery record survives deletion of its sender; such
references are reported as unavailable rather than removed.

Electron overlays live Agent status on the durable host projection, bounds the
exchange previews, and fetches it only while a session row is hovered or
focused. The renderer cannot invoke the host's mutating
`session.collaboration.*` methods. The plugin's `desktop.control` gateway is
the sole reviewed mutation surface and binds send/cancel authorization to the
active plugin Agent tool invocation.

A hover-card read that does not settle within the card's deadline is abandoned,
its late result is ignored, and the next bounded read is scheduled. While the
card is mounted but not visible (a hidden window, or a window without focus) the
loop keeps polling at a slower idle interval so a later focus change is picked
up. Polling still never overlaps reads and stops on unmount.

## 6. Agent Events

Pushed from main → renderer:

```ts
type AgentEventEnvelope = {
 sessionId: string;
 turnId?: string;
 ts: number;
 event: AgentEvent;
 /** Set on events emitted inside a subagent (D201, ADR 0062): the `Task` call
  * that spawned it, and the definition name. */
 parentToolCallId?: string;
 agentName?: string;
};

type AgentEvent =
 | { type: "agent_start" }
 | { type: "agent_end"; messageIds: string[] }
 | { type: "turn_start" }
 | { type: "turn_end"; subagentUsage?: MessageUsage }
 | { type: "message_start"; message: UiMessage }
 | { type: "message_update"; message: UiMessage;
     deltaText?: string; deltaThinking?: string;
     stream?: "delta"; resetText?: boolean; resetThinking?: boolean }
 | { type: "message_end"; message: UiMessage; replacesMessageId?: string }
 | { type: "tool_start"; toolCallId: string; toolName: string; args: unknown }
 | { type: "tool_update"; toolCallId: string; partialResult?: unknown }
  | { type: "tool_end"; toolCallId: string; result: unknown; isError?: boolean;
      toolUsage?: ToolTokenUsage }
  | ({ type: "planning_state" } & Omit<PlanningStateEvent, "sessionId">)
  | { type: "tool_permission_request"; request: ToolPermissionRequest }
  | { type: "compaction_start";
     reason: "manual" | "threshold" | "overflow" }
 | { type: "compaction_end";
     reason: "manual" | "threshold" | "overflow";
     ok: boolean; tokensBefore?: number; firstKeptMessageId?: string;
     willRetry: boolean; fallback?: "retained_tail";
     mark?: { id: string; throughMessageId: string;
              generation: number; summaryTokens: number;
              summarized: boolean;
              fallback?: "retained_tail" };
     error?: { code: string; message: string } }
 | { type: "error"; error: AppError }
 | { type: "status"; status: AgentStatus };
```

> These are **UI-normalized events**, not a pass-through of raw pi events.
> `packages/agent-runtime` is responsible for mapping pi events to this model.

Append-only `message_update` frames set `stream: \"delta\"` and omit growing
`content` / `thinking` from `message`. Consumers apply `deltaText` /
`deltaThinking` onto the live row (replace instead of append when `resetText`
or `resetThinking` is set). The runtime coalesces those frames on an ~16ms
interval and flushes immediately before tool, terminal, abort, error, and
retry events. `message_start` and `message_end` still carry a full
`UiMessage`. Snapshot replacements omit `stream`. These fields are additive
in protocol v11 (D412).

`status` events include an optional runtime-owned `activity` phase while a turn
is active and an optional monotonic `contextGeneration`. Generation zero is the
original window; every installed checkpoint advances it once. The renderer may
apply lifecycle fields from an older status frame, but it must not let that
frame replace context occupancy from a newer generation. `waiting-model` covers
initial prompt preparation through the first assistant event, preserving `since`
when the provider request is dispatched. `starting` is a legacy display alias;
`preparing` is the gap after a tool batch and before the next provider request;
`compacting` is an in-progress context checkpoint (threshold, overflow, or
manual); `recovering` is the silent-turn re-run; `retrying` is an abortable
provider backoff; and `waiting-subagents` is a parent wait on delegated work,
with a live running count and each target's latest coarse child action (waiting
for the model, thinking, or the current tool). The renderer keeps this status
per session and renders it as a compact inline row. The phase is cleared when
assistant or tool activity starts, or when the turn reaches a terminal event.
These phases explain quiet intervals; they do not replace message/tool
lifecycle events or imply a percentage of completion.

`planning_state` is the agent-runtime's local planning projection. Its optional
proposal and execution fields mirror the shared `PlanningStateEvent` shape
(`proposal`, `executionId`, and `executionState`). The full approved execution
descriptor uses `PlanExecution` and is carried by the host result/notification.
The authoritative host approval/queue transition is the separate `plans.changed`
notification forwarded through `IPC.event.plansChanged`.
`tools.output` is a host notification consumed by `packages/agent-runtime`
while a Bash tool runs; it is not an AgentEvent.

`turn_end` closes one model/tool turn but is not a terminal desktop run event:
another provider request may follow immediately. Renderer busy state and
durable turn completion therefore settle only on `agent_end` or `error`.
Compaction may prepare asynchronously: `compaction_start.background: true` does
not make an idle session busy or block the composer. Foreground/manual compaction
keeps its existing busy lifecycle. All new starts carry a stable presentation
slot; completion or failure updates it in place, and retries keep the first
start position. See [compaction presentation](compaction-presentation.md) for the
additive progress fields, persistence and reconciliation contract.

`compaction_end.mark` is present whenever a checkpoint was installed. It is the
renderer's whole view of that compaction: `id`, the `throughMessageId` anchor the
transcript row sits after, `generation` (how many checkpoints this session has
installed), `summaryTokens` (the summary's estimated context cost), and
`summarized` (`false` when the window rolled over without asking the model for a
summary), and `fallback` (`"retained_tail"` when summary generation failed and
the checkpoint carries only a recovery notice plus a retained tail; the row
labels it as a failed summary, never as a summary of N tokens). The mark carries
the bounded persisted summary needed by the row's on-demand viewer, including
a carried-forward fallback summary; it never carries the retained tail. The
complete record is read from `SessionDetail.compactions` on session open or
fork.

A background `compaction_end` and the status frame that advances its context
generation remain valid if they arrive after `agent_end`: the checkpoint is a
durable session boundary rather than a late provider frame. The renderer admits
those two events so the divider and post-checkpoint occupancy appear together,
while ordinary late status frames from the settled turn remain filtered. The
renderer buffers the advancing-generation occupancy between `compaction_start`
and `compaction_end`, then commits it with the divider in one state update.
Terminal provider errors retain the last durable occupancy snapshot.

Automatic summary failures may still produce a successful lifecycle event with
`fallback: "retained_tail"`; this means a durable, aggressively bounded tail
checkpoint was installed and the run may continue with reduced historical
context. Manual compaction never silently falls back.

Provider `error` events may include bounded diagnostic fields in
`AppError.details`: `phase` (`request` or `stream`), `providerStatus`,
`providerCode`, `providerWaitMs`, `streamMs`, `retryAttempt`, and, for a
network failure, `networkCategory`, `networkCode`, `networkSyscall`,
`networkHost` and `networkRoute` plus the request correlation fields
`requestMessages`,
`requestBytes` and `compactionGeneration`. These fields are additive and
redacted; they never carry credentials or an unrestricted provider response,
and the request fields are counts and byte sizes only. A transient stream
failure may be replayed once inside the
same turn without a terminal `error` event or a duplicate assistant message.
The second failure emits the terminal normalized `STREAM_FAILED` error.

## 6a. Notification API (D117, protocol v4)

Durable inbox requests are allowlisted preload invokes that Electron forwards
to the singular host RPC domain without renderer access to SQLite:

- `asterdesk/notification/list({ unreadOnly?, limit? })`
- `asterdesk/notification/markRead({ id })`
- `asterdesk/notification/markAllRead()`
- `asterdesk/notification/clear()`

The renderer invokes
`asterdesk/notification/setViewingSession({ sessionId })` whenever the chat
page's active session changes; `sessionId: null` clears the viewing context on
non-chat pages. A renderer-originated `agent/prompt` also carries a matching
`viewingSessionId` snapshot, which Electron installs before asynchronous turn
setup so a fast completion cannot beat the viewing-context update. Electron
combines this hint with Main-owned window visibility/focus at the terminal event
boundary. Missing, null, or mismatched context fails safe to notification. It
also invokes
`asterdesk/notification/showNative({ id, sessionId, kind, title, body })` after
localizing a new record, where `kind` is `"task" | "interactive"`. This
Electron-only request never crosses into the host RPC domain.

```ts
type AppNotification = {
  id: string;
  kind: "task.completed" | "task.failed";
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode?: string;
  createdAt: string;
  readAt?: string | null;
};

type NotificationListResult = {
  notifications: AppNotification[];
  unreadCount: number;
};

type NotificationChangedEvent = {
  notification: AppNotification;
};

type NotificationActivatedEvent = {
  id: string;
  sessionId: string;
};

type SessionsChangedEvent = {
  reason: "plugin.session.import" | "plugin.session.importBatch" |
    "plugin.session.rename" | "plugin.session.delete";
  pluginId: string;
};
```

Main sends two events:

- `asterdesk/notification/event/changed` after `session.endTurn` returns a
  newly inserted record. Renderer merges the record into its bounded local list
  and recalculates the exact unread count. Focus does not suppress completion
  records. Repeated terminal updates and aborted turns emit nothing; Host
  private-assistant report eligibility still applies.
- `asterdesk/notification/event/activated` after the user clicks Electron's
  native system notification. Renderer follows its existing session-selection
  path, including project activation for a project-bound session.

Plugin session mutations use the existing `sessionsChanged` event
(`asterdesk/session/event/changed`). An optional `sessionId` identifies the
affected conversation. In addition to `refreshSessions()`, the renderer
invalidates that transcript on message edits, reloads it if still visible and
idle, and drops deleted sessions. It must not switch focus or apply stale
reads. Without the id, refresh the catalog only. Plugins never send this event;
skipped imports do not emit it.

Calls to the renderer store's `refreshSessions()` action have at most one
session-list request in flight per store instance. Calls arriving while that
request is running share one follow-up request; their promises resolve
after that later response is committed, rather than accepting the older read.
Further calls during the follow-up form the next batch. Each batch commits
once, and a failed batch does not prevent a queued or later refresh. An import
refresh retains its own pre-refresh session baseline and project-reveal intent,
even if an earlier ordinary refresh already observed the imported rows.
Ordinary refreshes do not gain import-reveal behavior or change the current
session, project, or page. Bursts from parallel plugin workers therefore remain
current without issuing overlapping full-list reads within this refresh path.
Bootstrap and provider-refresh snapshots remain independent reads.

Electron Main owns task delivery and derives localized title/body text from the
structured record using the shipped catalogs. It delivers before forwarding the
inbox event to the renderer, so renderer reload or loss cannot block the native
request. The renderer does not re-announce task events. Electron accepts
`showNative` only for a valid notification/session pair. For `kind: "task"`, it
allows a native notification regardless of focus; for `kind: "interactive"`,
it preserves the exact-visible-session suppression while allowing a focused
background session to alert. In both cases the platform API is best-effort,
and a shown notification restores/shows and focuses the window before emitting
`activated`. No permission, scheduled-reminder, or plugin source enters the
task notification contract. Native delivery is best-effort; the durable
inbox remains authoritative when the OS suppresses a banner. On Windows,
Electron Main registers `net.aiuo.asterdesk` as the process AppUserModelID
before readiness and before any window is created. The ID matches the NSIS
package identity so notification attribution, notification settings, taskbar
grouping, and installed shortcuts resolve to `AsterDesk`, never the stock
Electron host. Production Windows startup ensures the owned Start Menu shortcut
has the current executable, application icon and AppUserModelID. Before sending
notifications, production startup also registers `DisplayName` and `IconUri` under
the current user’s owned `Software\Classes\AppUserModelId\net.aiuo.asterdesk`
key. `IconUri` points to a dedicated, tightly framed 256px PNG derived from the
canonical logo, cached by content hash in the profile so portable extraction
paths cannot invalidate old notifications. Matching metadata is not rewritten;
changed artwork uses a new cache URI. Other registry values, including activation
registration, are preserved. Failure is logged and retains shortcut fallback.
Development and isolated profiles skip both registration paths. Window/taskbar
ICO resources remain unchanged. Windows task and interactive requests use the
platform-owned header without adding a separate body image.
Completed titles contain the conversation
name; the localized body carries the response status and click instruction.
Requests enable the system notification sound by default, subject to OS
settings. Optional `AppSettings.notificationSound` is `{ mode: "system" | "off" }`
or `{ mode: "custom", assetId, name }`. None and custom silence native sound;
custom plays once after a native show acknowledgement through a Main-owned
sandboxed player. Missing/corrupt assets or unavailable settings remain silent.
Custom audio is independent of OS notification-sound/Do Not Disturb policy and
still respects system/app volume and device mute. Plugin-native permission
checks remain unchanged and use the same sound policy after authorization.

Additive main-window-only Electron capabilities (not host RPC or remote tools):

- `asterdesk/notification/sound/choose()` opens a native file picker and returns
  a managed custom sound preference or `null`; it never accepts a source path.
- `asterdesk/notification/sound/preview(preference)` validates a profile-local
  content-addressed asset and resolves when playback stops; it does not save.
- `asterdesk/notification/sound/stop()` cancels the pending/current preview;
  it cannot stop a newer automatic notification that replaced the preview.

Existing `settings.set` validates the optional preference at the Electron
boundary before persisting through the host-owned settings KV. Audio imports
are limited to MP3/WAV/OGG and 5 MiB, verified by signature/hash, and playback
is limited to ten seconds. A replacement sound, setting write, preview exit,
error, or shutdown releases the decoder. No protocol/schema version changes.

When the loaded current chat is visible and focused, the renderer acknowledges
its ordinary terminal notifications through the existing mark-read IPC. This
runs on focus/visibility restoration, completed navigation and inbox changes;
reselecting the sidebar row is not required. Pending transcript selection,
other chats and pending memories remain unread. Concurrent visible-view
acknowledgements coalesce per notification, recheck the viewed chat before each
subsequent write, and leave failed writes unread for a later retry. Assistant
report navigation retains its pre-load snapshot; its existing focus path may
acknowledge reports only in the loaded visible chat. No new IPC fields or
durable insertion rules are introduced.

Windows taskbar overlays use a packaged raster sprite for background attention
counts `1` through `99`, capped at `99+`. Electron nativeImage does not decode SVG.
Only newly announced unread IDs contribute; returning to the visible focused app
clears taskbar attention without marking other conversations read. Startup and
passive inbox refresh never replay historical unread totals. Reading/clearing
notifications reconciles pending attention IDs with the Host unread list. An
asynchronous count may only update the same live window and Host that initiated the read, and older reads never overwrite newer results.
Missing raster resources and native overlay failures are reported in diagnostics
without blocking the chat runtime or exposing notification bodies.

Interactive notification IDs match permission/question request IDs or plan proposal
IDs. Main observes successful existing resolution replies and closes only their
native handle; failures and stale Host replies preserve it. Focus/viewing-session
updates dismiss a visible current request without changing approval semantics.
Pending custom audio rechecks that request's resolution, visibility and dismissal
after media I/O, so an already handled request cannot start a late chime.
No IPC fields, Host methods, or persisted formats are added.

The viewing-session hint controls interactive suppression only. Window creation,
renderer reload, and renderer process loss clear the hint. A bounded process-local
notification-ID fence coalesces duplicate native requests without replaying old
inbox records on boot. Native `show`, failure and acknowledgement-timeout results
are logged separately from durable insertion. A `show` acknowledgement does not
prove that Windows displayed a banner or played audio under its current policy.

## 7. Session API

```ts
type SessionSummary = {
 id: string;
 title: string;
 messageCount: number;
 projectPath?: string;
 modelId?: string;
 providerId?: string;
  mode: "plan" | "goal" | "agent";
 thinkingLevel: SessionThinkingLevel;
 supportsReasoning?: boolean;
 supportedThinkingLevels?: ThinkingLevel[];
 updatedAt: string;
 createdAt: string;
};

type SessionMessageOrigin = {
 messageId: string;
 sourceSessionId: string;
 sourceTitle: string;
 targetSessionId: string;
 kind: "task" | "message" | "completion";
 replyToMessageId?: string;
};

type UiMessage = {
 id: string;
 role: "user" | "assistant" | "system" | "tool";
 content: string;
 /** Host-authenticated session collaboration origin; absent for human input. */
 sessionMessage?: SessionMessageOrigin;
 thinking?: string; // assistant reasoning, never folded into content
 usage?: MessageUsage; // provider-reported assistant usage
 responseDurationMs?: number; // model stream duration for throughput
 responseOutputTokens?: number; // estimated partial output when stop has no final usage
 toolName?: string;
 toolCallId?: string;
 toolArgs?: unknown;
 toolResult?: unknown;
 toolUsage?: ToolTokenUsage; // estimated tool call/result footprint
 error?: AppError;  // structured failure owned by this assistant turn
 createdAt: string;
 // Rows produced inside a subagent (D201, ADR 0062); absent on the session's own
 parentToolCallId?: string;   // `Task` call that spawned the delegate
 agentName?: string;          // delegate definition name
 // status/tool fields omitted here
};

type ToolTokenUsage = {
 argumentTokens: number;
 resultTokens: number;
 totalTokens: number;
 estimated: true;
};

type SessionDetail = SessionSummary & {
  messages: UiMessage[];
  /** Zero-based start offset when the renderer received a bounded page. */
  messageStart?: number;
  /** True when an older page can be requested with session.get. */
  hasMoreBefore?: boolean;
};
```

`messageCount` is the host-authoritative count of messages in the current
canonical transcript. The renderer uses it to distinguish an empty durable
session from a session whose title still looks untitled; title text is not a
session-state signal.

Electron main enriches session list/get/create/fork/configure results with
effective reasoning capability from the local models.dev record for that
session's exact provider/API URL and model. Sessions without a pinned
`providerId`/`modelId` inherit the app default provider/model for this
enrichment only. Desktop session create writes the then-current default (or an
explicit Composer draft override) into the durable ids; later default-model
changes do not rewrite an already created session. A home draft with no session
still follows the live default. An ID absent from the snapshot, or a session with no resolvable
default, gets `supportsReasoning: false` and `off`; cached/provider claims do
not replace catalog semantics. The Rust host remains authoritative only for the
durable `thinkingLevel`.

The global plugin launcher uses Electron-only allowlisted channels:

- `asterdesk/pluginLauncher/toggle` shows or hides the centered utility window
- `asterdesk/pluginLauncher/dismiss` hides it only when invoked by that window
- `asterdesk/pluginLauncher/event/shown` resets its query, reloads installed
  plugins, and restores input focus after every invocation

The launcher reuses `plugin/list` and `plugin/openPanel`; it adds no host-core
plugin RPC. The Electron main process also calls the additive host method
`keyboard.setGlobalShortcut({ binding })` to enable the Windows-only fallback
for the reserved `Alt+Space` binding. Host-core emits the notification
`keyboard.shortcut({ binding: "Alt+Space" })` when its low-level Windows
keyboard hook detects the chord; the hook consumes that chord so the active
window system menu does not open. Non-Windows hosts treat the method as a
no-op. `responseDurationMs` and `responseOutputTokens` are optional transcript
  metadata persisted in message metadata, so protocol v11 and storage schema v16
remain unchanged.

The Settings font picker (ADR 0083) reads installed system font families
through one Electron-only allowlisted channel:

- `asterdesk/app/systemFonts` returns `string[]` of installed system font
  family names (platform tooling in Electron main — `system_profiler` on
  macOS as the fallback only, with `osascript` JXA bridging the fast CoreText
  query `CTFontManagerCopyAvailableFontFamilyNames` as the primary path,
  PowerShell on Windows, `fc-list` on Linux), deduplicated, sorted, with
  hidden `.`-prefixed families excluded. The main process caches the result
  for 60 seconds; failures resolve to `[]`. The host RPC and protocol version
  are unchanged.

Minimal interface:

- `session/list`
- `session/create`
- `session/open(sessionId)` — validate and select an existing durable session
  through the reviewed desktop-control path; it does not create or mutate the
  session
- `session/fork({ sessionId, title?, throughMessageId? }) -> { session: SessionDetail }`
- `session/get({ id, messageBefore?, messageAround?, messageLimit?, contentLimit? })` — without
  read-window options returns the complete UI projection; with them returns a
  bounded newest/older page plus `messageStart` and `hasMoreBefore`. The
  content limit applies only to display values and never changes the lossless
  transcript or model context. `messageBefore` and `messageStart` are physical
  message-line positions in the transcript file, not deduplicated index counts.
  `messageAround` centers a bounded read on a stable message ID; it requires
  `messageLimit` and cannot accompany `messageBefore`. A missing target returns
  no session. Only the selected user/assistant text bypasses the display cap.
  Bounded responses also include exclusive `messageEnd` and `hasMoreAfter` for
  forward paging; reading windows never replace the live transcript cache.
  A nested target may also return `navigationParent`, the latest capped owning
  Task `UiMessage`. It is display context outside the physical page, not an
  extra history line. The renderer shares one reading view between ordinary
  paging, search navigation, and subagent details.
- `session/search({ query, offset? }) -> SessionSearchPage` forwards to
  `search.sessions`; host-core owns discovery, counts, filtering, and pagination.
- `session/searchContext(SessionSearchContextRequest) -> SessionSearchContext`
  forwards to `search.context`. This read-only text window is separate from
  `session/get` and must never enter the renderer's live transcript cache.
  Both channels are explicitly included in the preload IPC allowlist.
- `session/delete`
- `session/rename({ id, title }) -> { ok: boolean }` trims the title and
  accepts 1–80 Unicode code points. Blank or overlong titles are rejected as
  `INVALID_PARAMS`; a successful rename changes only session metadata and does
  not alter transcript content, message count, or activity timestamps.
- `session/summarizeTitle({ sessionId, userPrompt, assistantReply? }) ->
  { title }` validates the session and prompt in Electron main, resolves that
  session's provider/model, and runs one `thinkingLevel: "off"` one-shot
  completion. It never writes the title itself; the renderer applies the
  result through `session/rename` only while the session still has a default or
  first-prompt fallback title. A one-shot failure leaves that fallback intact.
- `session/getScratchPath({ sessionId }) -> { path }` returns the session
  scratch directory `<data_dir>/scratch/<sessionId>/` without creating it.
- `session/openScratchPath({ sessionId }) -> { ok, path }` resolves that same
  directory, creates it if missing, and opens it in the system file manager.
  The renderer supplies only the session id; Main rejects a path outside the
  scratch root.
- `session/importScan -> { sessions, truncated? }`
- `session/importRun(candidates) -> { imported, skipped, failed }`
- `modelConfig/importScan -> { providers }`
- `modelConfig/importRun(candidates) -> { imported, skipped, failed }`

Import candidates carry `projectPath: string | null` and
`messageCount: number | null`. A scan reads each source file fully up to the
importer's sampled-scan threshold; larger files are sampled (head + tail) so
scanning a multi-gigabyte archive stays interactive, and their `messageCount`
is null — the import list renders an em dash for it, while imported sessions
always compute their real message count at convert time. Codex discovery also
caps traversal at 250 session files, walking `YYYY/MM/DD` paths newest-first
(path date, not `updatedAt`). Hitting that cap sets `truncated.codex` to 250
so the renderer can say the list is incomplete. Scan titles come
from the first real user message: known synthetic injections (repo
instructions, the IDE-context family such as `# Context from my IDE setup:`
or `# Browser comments:`) are skipped, while pasted markdown starting with
`#` is kept. A corrupt or out-of-range stored timestamp falls back to the
source file's mtime, never to the import moment. A successful import
refreshes both sessions and the durable Projects index.

Codex conversion pairs both `function_call` and `custom_tool_call` with their
outputs by `call_id`. Namespaced tools retain `namespace.name`; custom-tool
input stays verbatim rather than being parsed as JSON. Outputs become tool
records. Known text-part arrays are joined with newlines without trimming
source whitespace; other JSON, including structured arrays and mixed-media
content, stays serialized instead of dropping non-text entries. An output
without a matching call still imports, using its own tool name when present.


`modelConfig/importScan` reads Claude Code, Codex, OpenCode, Pi, and CC
Switch config files from the user home directory and returns public provider drafts
(`source`, `externalId`, `name`, `baseUrl`, `apiStyle`, `modelIds`,
`hasSecret`). Secrets stay in the main-process scan cache and are written
through `providers.create` on `modelConfig/importRun`. Re-importing a
matching endpoint, API style, and credential is skipped; a different
credential at the same endpoint remains independent. OAuth tokens from those
tools are never copied. No host protocol or storage schema version bump.

A regenerate or edit-resend truncates the durable transcript before appending
its new user turn. `agent/prompt` accepts `truncateFromMessageId` — the identity
of the first message to drop — and forwards it to host-owned
`session.truncateFrom`, which resolves that identity against its own
transcript; an unresolvable id is rejected with `NOT_FOUND` rather than cutting
at a guessed position. The kept prefix never crosses the JSON-RPC pipe
(ADR 0216 / issue #211). The older `truncateBefore` count remains accepted, but it
is only correct when the caller holds the entire history: a renderer showing a
bounded window addresses different messages than the transcript does.
`agent/prompt` itself loads only a bounded `session.get` for launch
configuration.


`session/fork` is a protocol-v5 channel that creates an independent
session from the source session's current active transcript. When optional
`throughMessageId` is present, the copied snapshot ends at that message; an
unknown id returns `NOT_FOUND`. Ordinary Fork/Edit rejects active sources with
`AGENT_BUSY`. SideAsk supplies its existing `sideAskParent` relation and explicit
message anchor: the Host may copy a completed earlier turn while the parent
runs, expanding the cutoff to that completed turn end. Every active-turn anchor
remains forbidden; Host `CONFLICT` is normalized to IPC `AGENT_BUSY`.
Electron owns localization and supplies the user-facing branch title; the host
fallback title is reserved for non-UI callers.
The host assigns a new session id, message ids, and tool-call ids; it copies
the durable project/provider/model/mode/thinking/permission configuration but
does not copy turns, notifications, artifacts, scratch data, permission
grants, or regenerate revisions. The source session remains unchanged.
Message-scoped assistant Fork/Edit uses this option so the child receives a
new session id and therefore cannot reuse or mutate the source pi runtime or
its provider cache.

Protocol version 9 adds the checkpoint Plan contract: `SubmitPlan`, unique
`.pi/plan/*.md` artifact metadata, approve/reject-only responses, absolute
expiry, `plan_approvals` execution fields, shell catalog/identity fields, and
streamed stdout/stderr events. A v7 or older host, and any incompatible v8
peer, must fail the handshake so a desktop cannot display Plan while silently
losing the artifact, queue, shell, or policy boundary.
`asterdesk/agent/compact` and `session.appendCompaction` remain part of the v9
contract. The Goal contract is additive inside v9 (**D198**): `kind` is optional
on the wire and absent means `plan`, so a peer that predates Goal keeps working
and simply never negotiates one.

Protocol version 2 adds `thinkingLevel`, `UiMessage.thinking`, and
`message_update.deltaThinking`. A v1 peer must fail the version check instead
of silently discarding these fields.

`UiMessage.error` is an optional additive field. Provider failures attach the
same normalized `AppError` carried by the lifecycle `error` event to the
assistant message before `message_end`. Error messages persist with the
transcript but are excluded from restored model context.

The context inspector consumes two additive usage signals. `MessageUsage` is
the provider-reported assistant usage and `responseDurationMs` is the elapsed
sidecar stream time used to display output tokens per second. `ToolTokenUsage`
is a runtime estimate from the tool call arguments and result; providers do not
report per-tool allocation, so the renderer labels these rows as estimates and
never merges them into the exact provider total. Older peers may omit all of
these optional fields without breaking the v6 handshake.

`turn_end.subagentUsage` is the settled subagent total since the previous
emitted `turn_end` of the same durable turn. Parent `message.usage` stays the
provider-reported assistant usage (D103). Electron sums parent-message usages
plus `subagentUsage` into `session.endTurn.usage`.

### stats

- `asterdesk/stats/getTokenUsageHistory({ startDate?, endDate?, bucket? }) -> TokenUsageHistoryResult`

`bucket` is `day` | `week` | `month`. Omitted dates use the host default window
(53 weeks / 52 weeks / 24 months) in the host's local calendar. `week` keys use
ISO week year (`%G-W%V`). The result fills empty buckets in range. This channel
is not a Settings page; the user-facing dashboard is plugin `pi.token-insights`
(D335 / ADR 0173).

## 8. Settings / Secrets API

### settings
Non-sensitive config that can be returned to the UI:

- provider list (without secret plaintext)
- default model
- persisted `defaultCommandShell` from the host shell catalog
- persisted `largePasteThreshold` for oversized text-only composer pastes;
  host reads missing values as 600 and accepts integers from 1 through 1,000,000
- permission policy toggles
- UI preferences, including optional `AppSettings.keybindings` overrides keyed
  by the shared shortcut action ids; values are either `null` or portable
  `Mod+Shift+Key` strings and contain no platform-specific native accelerator
  strings. A missing entry uses the platform default, while `null` is an
  explicit disabled/Unbound state
- optional `AppSettings.developerMode`; absent and `false` both keep developer
  tools disabled
- optional `AppSettings.networkProxy` (`system` / `direct` / `custom` plus a
  proxy URL and bypass list). Absent means System. Custom accepts `http`,
  `https`, `socks5`, and `socks5h` URLs, including userinfo. Main applies
  Chromium `session.setProxy` (credentialed URLs through a loopback SOCKS5
  relay; issue #490) and Node env immediately; the agent sidecar is
  reconfigured without a process restart. `asterdesk/network/testProxy`
  runs one bounded Chromium fetch through the supplied config and does not
  persist it.

`settings.set` accepts a partial settings object. Host-core merges supplied
fields into the stored app settings, so omitted fields, including
`defaultCommandShell`, are preserved. Only an incoming shell field is shell
validated; the idle Plan/configuration gate runs only when its effective shell
would change. Unrelated writes and idempotent writes of the current effective
shell remain accepted while work is active. Legacy
`planApprovalPermissionMode` is ignored and stripped from current reads and
writes; it is not exposed or recreated.

### shell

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
```

Preload methods:

- `asterdesk/commandShell/list() -> CommandShellCatalog`
- `asterdesk/settings/set({ defaultCommandShell }) -> { ok: true }`

Settings shell writes accept only an available ID for the current platform and
reject unknown, unavailable, or wrong-platform IDs. A genuine effective shell
change is accepted only while all sessions and Plan/Goal work are idle. If a
persisted ID later becomes unavailable, the catalog selects the first available
platform shell and sets `fallback: true`; if no choice is available, Bash
returns `SHELL_NOT_FOUND`.
Each turn pins the effective ID and dialect. The runtime transports both values;
host rejects a changed pin before permission evaluation and before spawn with
`COMMAND_SHELL_CHANGED`.

### secrets
- `secrets/set(providerId, apiKey)`
- `secrets/delete(providerId)`
- `secrets/has(providerId) -> boolean`

Forbidden:
- Writing the full API key into ordinary logs
- Holding API key plaintext long-term in the renderer

### vendor accounts (OAuth, D237/D240)

Signing in with a vendor subscription is an Electron-main conversation, so it
uses IPC only — the host protocol version is unchanged. Five invoke channels
plus one event channel:

- `asterdesk/providers/oauth/vendors() -> { vendors: OAuthVendor[] }`
- `asterdesk/providers/oauth/start({ vendorId }) -> { loginId }`
- `asterdesk/providers/oauth/respond({ loginId, promptId, value? })` — an
  absent `value` cancels that prompt, which aborts the flow
- `asterdesk/providers/oauth/cancel({ loginId }) -> { ok: boolean }`
- `asterdesk/providers/oauth/delete({ providerId }) -> { ok: true }` deletes
  one OAuth account's provider row and its scoped credential
- `asterdesk/providers/oauth/event` streams `OAuthLoginEvent`

```ts
type OAuthLoginEvent = { loginId: string; vendorId: string } & (
  | { kind: "info"; message: string; links?: Array<{ url: string; label?: string }> }
  | { kind: "authUrl"; url: string; instructions?: string; opened: boolean }
  | { kind: "deviceCode"; userCode: string; verificationUri: string;
      intervalSeconds?: number; expiresInSeconds?: number }
  | { kind: "progress"; message: string }
  | { kind: "prompt"; request: OAuthPromptRequest }
  | { kind: "promptCancelled"; promptId: string }
  | { kind: "done"; providerId: string; accountLabel?: string }
  | { kind: "error"; message: string }
  | { kind: "cancelled" }
);
```

A flow may raise its first event before `start` has replied — OpenAI Codex
asks browser-or-device-code in the same tick the login begins — so the renderer
must subscribe to the event channel *before* it invokes `start`, hold what
arrives while `loginId` is unknown, and release the matching events in order
once the reply lands. Subscribing after the reply drops that first prompt and
the flow waits forever on a question nobody was shown.

`start` must also be called exactly once per attempt, from a user action rather
than from a React effect — StrictMode runs an effect twice on mount, and a
second attempt opens a second browser and contends for the same local callback
port. The renderer's session object keeps every event it has delivered and
replays it to a later subscriber, so a dialog may mount, unmount and mount
again without restarting anything. Main defends the same invariant from its
side: a `start` for a vendor whose attempt is still in flight cancels that
attempt and waits for it to unwind before beginning the next one.

Every flow shape — browser callback, device code, a pasted code, a vendor
choice — travels this one stream, so the renderer renders what arrived instead
of branching per vendor. `opened: false` means the browser could not be
launched and the user must copy the link. `promptCancelled` means the flow
answered a question itself (a callback that beat the paste box), so the input
must disappear on its own.

Forbidden here as well: no event carries a token, a refresh token, or an
authorization code. `accountLabel` is a display string.

## 9. Project API

- `project/open()`: system directory picker
- `project/pickFolders()`: multi-select directory picker used by the
  renderer-owned Create project dialog; returns selected absolute paths without
  changing the active workspace
- `project/clone({ url })`: pick a parent directory, `git clone` the URL into
  it, and return the cloned workspace (the renderer then activates it)
- `project/cloneCheckout({ url, parentPath })`: `git clone` a public remote
  into an explicit parent folder and return `{ path, name }` without changing
  the active workspace; the Create project dialog uses it before it creates the
  logical project group
- `project/openFolder(path)`: open a known project directory in the system file
  manager
- `project/get()`: current workspace
- `project/list()`: durable project records, including import-created entries
- `project/memory/get(path)`: read the host-owned memory for a canonical project
  path
- `project/memory/save(path, entries)`: replace that project's durable memory
  entries; the host derives a readable `content` value, caps it at 32 KiB, and
  uses it as context in the next session launch. Legacy callers may still save
  plain `content`.
- `project/set(path)`: set workspace
- `project/clear()`

Returns:

```ts
type ProjectWorkspace = {
 path: string;
 name: string;
};

type ProjectRecord = {
 id: number;
 path: string;
 name: string;
 pinned: boolean;
 createdAt: number;
 lastOpenedAt: number;
};

type ProjectMemory = {
 content: string;
 entries?: ProjectMemoryEntry[];
 updatedAt?: number;
};

type ProjectMemoryEntry = {
 id: string;
 title: string;
 content: string;
};
```

## 10. Tool Permission API

When a tool requires confirmation:

1. main sends `tool_permission_request`
2. UI shows a confirmation card
3. UI calls `tool/resolvePermission`

```ts
type ToolPermissionRequest = {
 requestId: string;
 sessionId: string;
 toolCallId: string;
 toolName: string;
 argsPreview: unknown;
 risk: "low" | "medium" | "high";
 reason: string;
 /** Definition name when a subagent asked (D201, ADR 0062); absent for the
  * session's own calls, together with the `Task` call that spawned it. */
 agentName?: string;
 parentToolCallId?: string;
};

type ToolPermissionResolution = {
 requestId: string;
 decision: "allow-once" | "allow-session" | "deny";
};
```

A session can hold more than one open request once it runs parallel subagents.
The renderer queues them per session and answers the oldest first; the resolution
contract is unchanged, because it was already keyed by `requestId`
(`04-ux/03-permission-ux.md` §6a).

Plan does not replace this generic permission contract. A Plan `Bash` call
uses the normal session-scoped permission flow: `ask` and `accept-edits` emit a
tool permission request, while `auto` executes without confirmation. Plan
approval is a separate state transition and always uses the `plan` methods
above.

## 11. Version Compatibility

- IPC/host contract version field: `protocolVersion: 11`
- Breaking changes must bump the version and record an ADR
- renderer and main validate the version at startup; on mismatch, prompt to upgrade/reinstall
- Protocol v4 adds notification records, channels, and the
  notification-bearing `session.endTurn` result. A v3 peer is rejected rather
  than silently losing durable completion/failure events.
- The optional viewing-session invoke and `createNotification` end-turn field
  are additive v4 behavior. Older callers omit the field and retain the
  fail-safe default of creating notifications.
- Protocol v5 adds the required `session/fork` snapshot operation. A v4 peer is
  rejected before chat becomes interactive instead of exposing a branch
  command that can only fail at invocation time (ADR 0023).
- Protocol v6 added durable context checkpoints plus the manual/lifecycle
  channels. A v5 peer is rejected because silently omitting a checkpoint can
  make the next provider request unsafe (ADR 0030).
- Protocol v9 supersedes the earlier v7 Plan contract. It adds `SubmitPlan`,
  exact unique artifact metadata, approve/reject-only resolution, 30-minute
  absolute expiry, `plan_approvals` execution states, shell selection and
  pinned ID/dialect, and streamed command output. A v7/v8 peer is rejected
  before the UI becomes interactive because it cannot enforce or represent this
  boundary (ADR 0053/0054). `SubmitGoal` and the optional `kind` discriminator
  ride along inside v9 and need no version bump, because an absent `kind` is
  exactly the pre-Goal behavior.

## 12. Plugin API (host UI side)

Minimal interface:

- `plugin/list`
- `plugin/loadDev(path)`
- `plugin/reload(id)` — reload a registered development plugin from its stored
  path and refresh its permission ceiling
- `plugin/installFromPath(path)`
- `plugin/enable(id)`
- `plugin/disable(id)`
- `plugin/uninstall(id)`
- `plugin/getPermissions(id)`
- `plugin/setPermission(id, permission, allowed)` (optional fine-grained)
- `plugin/setScope(id, scope)` (D192)

Returned summary:

```ts
type PluginSummary = {
 id: string
 name: string
 version: string
 enabled: boolean
 source: "installed" | "dev"
 status: "ready" | "error" | "disabled"
 errorMessage?: string
 permissions: string[]
 scope?: ActivationScope
}
```

## 12a. User MCP server API (D193)

User-owned MCP configuration is stored as one JSON file per id under
`~/.agents/servers/<id>.json` or `<project>/.agents/servers/<id>.json`.
Enablement is not written to those files; host-core stores it in the
application-local `<data>/agent-capabilities/mcp.json` state file.

- `mcp.list({ level, projectPath? })` → `{ servers: McpServerRecord[]; statuses: McpServerStatus[] }`
- `mcp.active({ projectPath? })` → the effective runtime list
- `mcp.upsert(server)` — creates or replaces the file at the requested level
- `mcp.remove({ id, level, projectPath? })`
- `mcp.setEnabled({ id, enabled, level, projectPath? })`
- `mcp.setScope` remains a compatibility-shaped call; the Settings page uses
  the explicit capability level and local state instead

A project-level request without `projectPath` is invalid. `mcp.active` removes
project records from the global set by id or case-insensitive label before it
filters disabled records, so a disabled project record still shadows a global
one. The desktop-only `mcp/test` IPC action forces one connection test and
returns its status to the MCP editor.

Desktop-only channels scan configuration written by other agent tools on the
same machine — Claude Desktop (`claude_desktop_config.json` on macOS, Windows
and Linux), Claude Code (`~/.claude.json` and `~/.claude/settings.json` merged),
Cursor global and per-project `mcp.json`, Codex (`~/.codex/config.toml`
`[mcp_servers.*]`), opencode (`~/.config/opencode/opencode.json` `mcp` map) —
so the user can review and batch-import into this app's MCP list. ChatGPT
desktop is listed as a placeholder because it has no public configuration path
yet.

- `asterdesk/mcp/importScan` — `{ projectPath? }` →
  `{ candidates: ExternalMcpCandidate[], sources: ExternalMcpSourceReport[] }`.
  Missing files, ENOENT and parse errors surface on `sources[].error`; one bad
  source never fails the scan. Per-source de-duplication keeps the cross-source
  copies so the user can pick which install to import.
- `asterdesk/mcp/importRun` — `{ items: ExternalMcpImportItem[] }` →
  `{ imported, skipped, failed }`. Main calls `mcp.upsert` once per item,
  omitting `disabled` from the server payload and following up with
  `mcp.setEnabled({ enabled: false })` when the source marked the server
  disabled. One failure never blocks the rest; conflicts land in `skipped`
  and every other error lands in `failed`.

```ts
type McpServerStatus = {
 serverId: string
 state: "idle" | "connecting" | "ready" | "failed"
 toolCount: number
 toolNames?: string[]
 message?: string
 updatedAt: number
}
```

Tools reach the agent as `mcp_<serverId>_<toolName>`, disjoint from the plugin
bridge's `plugin_` namespace (D015).

## 12b. User skill API (D194)

User skills are Markdown documents scanned from `~/.agents/skills` and
`<project>/.agents/skills`. Both direct Markdown files and the conventional
`<skill>/SKILL.md` shape are accepted. Enablement is stored in
`<data>/agent-capabilities/skills.json`, never in the document. Catalog ids
are ASCII slugs: the frontmatter `name` when it slugifies, otherwise the
skill directory name for `SKILL.md` (not a staging folder such as
`Downloads`), otherwise a stable `skill-<hash>` so a non-ASCII title is still
listed. Folded YAML `description: >` / `|` blocks flatten into the catalog
one-liner.

- `skills.list({ level, projectPath? })` → `{ skills: UserSkillRecord[] }`
- `skills.active({ projectPath? })` → the effective runtime list
- `skills.create(skill)`
- `skills.import({ path, level, projectPath?, shape?, mode?, id?, name?, description? })`
  — imports one Markdown skill. `shape` is `"file"` (default when `path` is a
  regular file) or `"dir"` (Anthropic-style `<name>/SKILL.md` plus resources).
  `mode` is `"copy"` (default, byte-for-byte replica so a moved or deleted
  source cannot break the skill) or `"link"` (symlink so external edits appear
  on the next scan; `SKILL_INVALID` if the OS or file system refuses a symlink).
- `skills.update({ id, ...skill })`
- `skills.read({ id, level?, projectPath? })` → `{ skill, body }`
- `skills.remove({ id, level?, projectPath? })`
- `skills.setEnabled({ id, enabled, level, projectPath? })`

The list contains frontmatter-derived `name` and `description`, not the body.
Only the description enters the prompt, and the body is fetched when the model
invokes `Skill` (D174). A missing file is removed from the list and its local
state is pruned during the next scan.

Desktop-only channels scan skill folders written by other agent tools on this
machine — `~/.claude/skills/`, `<project>/.claude/skills/`, and the app's own
`~/.agents/skills/` (or `ASTERDESK_AGENTS_DIR/skills/`) plus its project
equivalent — so the user can review candidates and batch-import them. Both the
single-file (`<id>.md`) and Anthropic-style directory (`<name>/SKILL.md`)
shapes are detected.

- `asterdesk/skill/importScan` — `{ projectPath? }` →
  `{ candidates: ExternalSkillCandidate[], sources: ExternalSkillSourceReport[] }`.
  Missing directories and read errors surface on `sources[].error`; one failing
  source never aborts the scan. Candidates from `~/.agents/skills/` carry an
  "already in current registry" warning so the UI can filter or highlight them.
- `asterdesk/skill/importRun` — `{ level, projectPath?, mode?, items }` →
  `{ imported, skipped, failed }`. Main calls `skills.import` once per item,
  passing `path = shape==="dir" ? rootDir : sourcePath` and forwarding `mode`
  and per-item `id`/`name`/`description`. A conflict lands in `skipped` and
  every other error lands in `failed`; one failure never blocks the rest. Batch
  import is still bounded by `MAX_SKILLS` (128 per level).

Desktop-only skill market channels (not host RPC) live on Electron IPC:

- `asterdesk/skill/market/search` — `{ query, sources[] }` →
  `{ entries, failedSources, failureKinds, failureDetails }`. Main aggregates
  builtin-safe catalog JSON and GitHub repo SKILL.md scans. Source URLs must pass
  the public-HTTPS policy (ADR 0243). One failing source is dropped; the rest
  still return. `failureKinds` maps each name in `failedSources` to `policy`
  (the guard judged the target's own non-public address and refused it),
  `fake-ip` (it judged a fake-IP placeholder the local proxy invented for the
  name — Clash's `198.18.0.0/15`; still refused on a direct or unreadable route,
  where the guard fails closed and this app would dial that address itself, but a
  condition of the local network rather than a fact about the source),
  `unresolved` (the local DNS lookup returned no answer, so no address was
  judged), or `network`.
  `failureDetails` carries the same keys with the host that actually failed, the
  address it resolved to, the guard's own `reason`, that address's class, and the
  route the guard judged it on (`proxied`, `direct`, or `unknown` when the
  transport reported no readable route, ADR 0272), which is what lets the panel
  name *what* was refused — "your proxy answered github.com with 198.18.0.1" —
  instead of only which source went quiet. A judged refusal and a fake-IP refusal
  both surface as `NETWORK_POLICY_BLOCKED` (both are refusals the guard decided),
  and an unanswered resolver as `NETWORK_RESOLVE_FAILED` (spec 08 §3.1); the
  install sheet classifies a failed preview on those codes together with the
  structured `reason`.
- `asterdesk/skill/market/fetch` — `{ entry }` → `{ name?, description?, body, resources? }`.
  Main fetches the document over the same policy, splits frontmatter, and may
  attach sibling `.md` files from a jsDelivr listing. The renderer installs
  through existing `skills.create`. That policy is the main-process
  public-network client: syntactic URL guard, DNS classification, per-hop
  redirect revalidation, and bounded responses — the renderer never reaches
  the network directly. Catalog ids are sanitized to host
  `valid_capability_id` (`[a-z0-9][a-z0-9-]{0,63}`).

Desktop-only MCP market channels (not host RPC) live on Electron IPC:

- `asterdesk/mcp/market/search` — `{ query?, sources[], more? }` →
  `{ entries, failedSources, exhausted }`. Main validates source URLs, pins
  each resolved public address, follows only bounded HTTPS redirects, and keeps
  cursor state for browse and server-side search. One failed source does not
  discard successful sources; the response and caches are bounded.

### MCP OAuth (ADR 0283)

Browser-based OAuth 2.1 authentication for HTTP MCP servers is handled in the Electron main process via non-blocking IPC invocations and an event stream:

- `asterdesk/mcp/oauth/start({ id, level?, projectPath? }) -> { ok: true, loginId }`
  Initiates OAuth metadata discovery and PKCE authorization code flow. Returns immediately; user browser navigation and callback exchange proceed asynchronously in the background.
- `asterdesk/mcp/oauth/cancel({ loginId?, id? }) -> { ok: boolean }`
  Aborts an in-flight authorization attempt, tears down the local loopback HTTP server, and cancels pending timers.
- `asterdesk/mcp/oauth/event` streams `McpOAuthLoginEvent` to the renderer:

```ts
type McpOAuthLoginEvent = {
  loginId: string;
  serverId: string;
} & (
  | { kind: "authUrl"; url: string; instructions?: string; opened: boolean }
  | { kind: "progress"; message: string }
  | { kind: "done"; status: McpServerStatus }
  | { kind: "error"; message: string }
  | { kind: "cancelled" }
);
```

#### Status and Token Storage
- `McpServerStatus` includes:
  - `hasOauth: boolean` — whether the server has an encrypted OAuth secret stored in host-core (`secret:mcp:<serverId>:oauth`).
  - `authRequired: boolean` — flags that a connection attempt or `tools/call` returned HTTP 401 Unauthorized and user re-authentication is required.
- OAuth tokens (`accessToken`, `refreshToken`, `expiresAt`, `resource`, `clientId`, `redirectUris`) are persisted exclusively in host-core encrypted secrets under `secret:mcp:<serverId>:oauth` and never exposed to the renderer. Authorization-server endpoints must be HTTPS (loopback HTTP is the only exception). Token-endpoint error bodies stay in main-process logs and are not copied into renderer events.

## 12c. Subagent API (D202)

User-owned subagents are global-only Markdown documents under
`~/.agents/subagents/<id>.md`. There is no project-level subagent directory.
Enablement is stored in `<data>/agent-capabilities/subagents.json` and is never
written into the Markdown file.

- `agents.list` → `{ subagents: UserSubagentRecord[] }`
- `agents.active` → enabled global documents
- `agents.create(subagent)` — duplicate names fail with `SUBAGENT_INVALID`
- `agents.update(id, subagent)`
- `agents.read(id)` → `{ subagent, body }`
- `agents.remove(id)`
- `agents.setEnabled(id, enabled)`
- `agents.disabledBuiltins` → `{ disabled: string[] }`
- `agents.setBuiltinEnabled(id, enabled)` → `{ id, enabled }`

The `thinkingLevel` field accepted by `agents.create` and `agents.update` may
be a canonical thinking level, `omit`, or the empty string. The empty string
clears the override; `omit` is persisted as `thinkingLevel: omit` and tells the
runtime not to send a provider thinking override.

The `model` field accepted by `agents.create` and `agents.update` must be a
`<provider>/<model>` pin. The empty string clears the pin; a value with no
provider half is rejected with `SUBAGENT_INVALID` instead of being stored,
because no resolver could ever look it up. The provider half is matched by a
normalized alias at both ends of the app, so a display name containing spaces
is valid.

The `tools` array may include the token `inherit` (ADR 0246). `inherit` alone
is a valid grant; host-core must not drop the document. Settings round-trips
the token as `tools: inherit` or `tools: [inherit, Bash]`.

`agents.disabledBuiltins` and `agents.setBuiltinEnabled` carry activation for the
shipped builtins, which have no document to switch (ADR 0270). Handles are stored
at the global level in `<data>/agent-capabilities/subagent-builtins.json`, a file
of its own: the user-document scan prunes state for ids it cannot see, and a
builtin is never scanned, so a shared file would drop every builtin exclusion on
the next scan. `agents.setBuiltinEnabled` normalizes the id the way a document
name is normalized and rejects an empty one with `SUBAGENT_INVALID`; a handle no
current builtin uses is stored inertly rather than refused, because host-core
does not ship the builtin list.

Electron's `subagent/list` IPC channel exposes the same global-only list to
Settings > Agent > Subagents. `subagent/catalog` returns the effective Task
catalog — enabled user documents merged with the five shipped builtins, minus the
builtins the user switched off — together with `builtins`: every shipped
definition that still wins its handle, each carrying `enabled`, so the page can
render a switched-off default as a row with its own switch. The runtime catalog
combines the same sources and applies the same exclusions; it does not scan
`.pi/agents` or any project capability directory.

## 12d. Capability level and local activation

Skills and MCP management calls use:

```ts
type AgentCapabilityQuery = {
 level: "global" | "project"
 projectPath?: string
}
```

Global records default to enabled and may have a per-project override. Project
records have state for their owning project. The host prunes state for deleted
files while scanning; deleting a global file removes all of its project
overrides. These records are independent from plugin `ActivationScope`.

## 13. Command Palette API

- `commandPalette/search(query)`
- `commandPalette/execute(commandId)`

Command sources:
- Built-in commands
- Plugin contributes.commands

## 13a. Work Panel APIs

Work panel channels are Electron-main implementations. User-driven workspace
operations resolve the visible root from `workspace.get` and fail closed
without one. Agent-driven BrowserPreview routing resolves the originating
conversation through `session.get`, so a background preview never inherits the
visible session's workspace.

### workspace

- `workspace/diff()` → `WorkspaceDiff { repo, clean, files: DiffFile[], truncated? }`.
  This legacy diagnostics channel may inspect the current working tree, but it
  is not the Review source of truth. The Review UI reads message-owned review
  records from transcript tool results instead, so a commit cannot erase a
  recorded change.
- `workspace/review/rollback({sessionId, snapshotId})` →
  `ReviewRollbackResult`. The host verifies the current post-tool hash before
  restoring the snapshot; it returns `rolledBack`, `alreadyRolledBack`,
  `conflict`, or `unavailable` and never overwrites a conflicting later edit.

### Work-panel guest hosting (ADR 0303)

- `asterdesk/workPanel/guests/get()` returns the normal IPC envelope containing
  `{ revision, guests }`. Only the current main-window main frame may invoke it.
- `asterdesk/workPanel/guests/changed` sends the same snapshot only to that window.
  Each descriptor contains `{ id, src, partition, bounds, visible, layer, owner? }`;
  `layer` is `plugin` or `page`. These are ephemeral main-issued attachment
  capabilities, not stored tab data or a public plugin/MCP API.
  `owner` is the main-owned presentation identity `{ sessionId: string | null,
  tabId: string }`, assigned when browser/plugin chrome selects a tab. A managed
  renderer paints and accepts input only when that identity matches its current
  plugin surface. An absent owner cannot authorize painting in a managed panel;
  this presentation check does not replace main's attachment or tool permissions.
- Renderer subscribes before the initial read, ignores older/equal revisions,
  mounts each identity once and only changes geometry/visibility thereafter.
  It never chooses preload, preferences or target URL through this channel.
- Existing browser/plugin bounds and visibility channels remain unchanged.
  `ASTERDESK_WORK_PANEL_BACKEND=native` publishes no DOM guest descriptors and
  keeps native overlay hiding. The new channels do not alter Host RPC schemas.

### browser (D100, D333)

Chrome and agent CDP live in bundled plugin `pi.browser` over `pi.browser.*`.
Renderer IPC kept for the Plan-safe preview facade and URL fallback:

- `browser/openExternal({url?})` — allowlisted http(s)/mailto, or the current
  guest URL when omitted
- event: `browser/event/state {url, title, isLoading, canGoBack, canGoForward}`
  (also pushed to plugin views as `browser:state`)
- agent preview event: `browser/event/preview {sessionId, path?, url?}`.
  Electron Main validates a workspace `path` inside that session's project,
  loads the guest when that conversation's plugin view is visible, and the
  renderer opens `plugin:pi.browser/browser` with `location` in the matching
  runtime panel context. Navigation of a background session does not steal the
  visible guest.

### fs (read-only)

- `fs/list({path})` → entries sorted dirs-first; ignores `.git`,
  `node_modules`, and the default ignore subset of
  [15-workspace-ignore-rules](15-workspace-ignore-rules.md)
- `fs/read({path, mimeType?})` → text (≤512KB) / image data URL (≤5MB) /
  binary / tooLarge. Relative paths resolve inside the workspace root;
  `attachments/<sha256>` blobs and absolute paths already inside the
  workspace, `<data_dir>/scratch/`, or `<data_dir>/attachments/` are also
  accepted after a realpath check (D334 / ADR 0172), as is an absolute path in
  another folder of the same project group (ADR 0249 §5, ADR 0263). A known
  image extension wins over `mimeType`; extension-less blobs accept only the
  image MIME allowlist. Traversal, `~`, and other escapes are rejected
  (`INVALID_ARGUMENT`).
- `fs/readImageDataUrl({ref, mimeType?})` → `FsImageDataUrlResult`
  (`image` with `dataUrl`, or `missing` / `notImage` / `tooLarge`). Same
  containment as `fs/read`. Never returns non-image bytes. Renderer-only;
  not a plugin host API.
- `fs/reveal({path})` → reveal in Finder. Same containment as `fs/read`.
- `fs/open({path})` → open with the OS default application. Same lexical
  containment as `fs/read` (without the extra realpath step used by reads).
- `fs/resolveRef({ref, sessionId?})` → `FsChatRefResolveResult`
  (`{ match: FsChatRefMatch | null }`, the match naming the answering `root`
  (`workspace` / `scratch` / `attachments`), the `relativePath` relative to that
  root, the absolute `absolutePath`, `matchedBy` (`exact-relative` /
  `exact-absolute` / `path-suffix` / `basename`), and — for a `workspace` match
  — `projectRoot` (`{ path, name, primary }`), which names the project folder
  that answered); `sessionId` selects the
  session whose scratch store is searched. Completes a file reference the agent
  printed in chat, because the renderer cannot see the session's own scratch
  store: an absolute reference that already names a real file inside a known
  root wins outright, and an `attachments/<sha256>` blob resolves against the
  attachment store directly; otherwise the roots are searched in priority order
  — the open project first, the session's own scratch store
  (`<data_dir>/scratch/<sessionId>/`, ADR 0124) second, the attachment store
  last — and the first root that answers wins. The project is the folder group
  behind the open workspace (ADR 0249): its primary folder answers before its
  other folders, which are then searched in the group's own order (ADR 0263),
  so a shorthand resolves in a sibling folder as readily as in the primary one,
  and the match names the folder that answered. Inside one root an exact path
  beats a shorthand; among shorthands the longest matching tail wins, then the
  shallowest path. The files-panel ignore set applies. A reference that matches
  nothing returns `match: null`; resolving never opens anything (ADR 0262).
- `fs/list` stays workspace-only; traversal outside is rejected
  (`INVALID_ARGUMENT`).

## 13b. Desktop Menu and Window APIs

The preload exposes a synchronous, read-only `platform: NodeJS.Platform`
value so the renderer chooses native macOS chrome or menu-free Windows/Linux
frameless chrome before first paint.

Main-to-renderer application commands use one allowlisted event:

```ts
type AppMenuCommand =
  | "newTask" | "openProject" | "openSettings"
  | "openCommandPalette" | "toggleSidebar"
  | "openHelp" | "openLogs" | "checkForUpdates";

event: menu/event/command { command: AppMenuCommand }

menu/rendererReady() -> { ready: true }
```

The renderer subscribes to `menu/event/command` before invoking
`menu/rendererReady`. Main waits for that acknowledgement when a native menu
command creates or reloads a window, so startup timing cannot drop the first
command.

Renderer-owned Windows/Linux keyboard shortcuts execute zoom and fullscreen
operations through `menu/nativeAction`. The retained compatibility surface
also supports editing and window operations. Its request is restricted to the
exported `NATIVE_MENU_ACTIONS` tuple; unknown values fail rather than becoming
a generic main-process command surface:

```ts
type NativeMenuAction =
  | "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll"
  | "reload" | "zoomIn" | "zoomOut" | "resetZoom"
  | "toggleFullScreen" | "minimize" | "toggleMaximize" | "close"
  | "restoreMainWindow" | "toggleMainWindow";

menu/nativeAction({ action: NativeMenuAction })
  -> { maximized: boolean; fullScreen: boolean }
```

Developer tools use a dedicated Main-owned gate rather than a generic native
menu action:

```ts
devtools/toggle({ open?: boolean }) -> { open: boolean }
```

Main rejects the request while `AppSettings.developerMode` is not `true` or no
live window exists. The same stored flag gates F12 on all platforms,
Ctrl+Shift+I on Windows/Linux, and the macOS View-menu role. Disabling the flag
closes an already-open developer-tools window.

`window/control` accepts the exported `WINDOW_CONTROL_ACTIONS` tuple:

```ts
type WindowControlAction =
  | "getState" | "minimize" | "toggleMaximize" | "close";

window/control({ action: WindowControlAction })
  -> { maximized: boolean }
```

On Windows/Linux, `minimize` performs the native OS minimize transition so
the window remains represented in the taskbar and can be restored there. A
Windows/Linux close still follows the persisted close-behavior choice below;
it is the close path, not minimize, that can hide the window to the tray.
macOS keeps its native Dock/tray minimize behavior.

Windows/Linux close behavior (D230, ADR 0090) is read and written through
two additive Main-owned channels. `closeBehavior/get` returns the persisted
preference and whether the platform supports it (macOS keeps the native
Dock lifecycle and reports `supported: false`); `closeBehavior/set`
accepts a settable `CloseBehavior` (`tray` or `quit`) and persists it:

```ts
type CloseBehavior = "ask" | "tray" | "quit";

window/closeBehavior/get -> { behavior: CloseBehavior; supported: boolean }
window/closeBehavior/set({ behavior: "tray" | "quit" })
  -> { behavior: "tray" | "quit" }
```

`ask` is the transient unset state reported by `get`; it is never settable
— the first close prompts once, and once a choice exists it can be switched
but not reverted to prompting. `ask` and unknown values fail with
`INVALID_ARGUMENT` rather than being coerced, and `set` fails the same way on
macOS, where there is no close behavior to configure. Setting a behavior does
not touch the tray icon: D216 (ADR 0078) creates one at startup on every
platform, and minimize-to-tray needs it whichever close behavior is stored.

Maximize/unmaximize changes also emit
`window/event/maximized`. Unknown actions fail. These Electron-only channels
do not cross into host-core and do not change the host RPC protocol version.
The preload intentionally exposes no arbitrary BrowserWindow resize channel.
Plugin panel chrome uses a separate Electron-local
`pi-plugin-panel-window-control` channel with the same four semantic actions,
but the handler resolves the target strictly from the sender's live panel
window. The preload consumes this channel internally for its closed-Shadow-DOM
titlebar; it is not added to `window.pluginBridge` or the shared host protocol.
The work-panel geometry seam is retained for Electron compatibility, but the
panel is renderer-owned and never changes native window bounds (ADR 0151):

```ts
window/setWorkPanelReservation({ width: 0 | number })
  -> { requested: number; reserved: number }
```

`width` must be a finite integer JSON number equal to `0` or inside the
inclusive `244..720` range. Strings, booleans, null, fractional values, and
other malformed payloads fail with `INVALID_ARGUMENT` rather than being
coerced. The internal dock normalizes every valid request to zero and returns
`{ requested: 0, reserved: 0 }`; positive values are accepted only as a
backwards-compatible no-op. Repeating a request never changes native bounds.

The legacy chat-width/event shapes remain Electron-local compatibility surfaces,
but the visible internal dock does not call them or use them to resize the
window:

```ts
window/setWorkPanelChatWidth({ width: number })
  -> { requested: number; applied: number }

window/event/workPanelResize
  -> { phase: "preview" | "commit"; panelWidth: number }
```

`window/setWorkPanelChatWidth` and `window/event/workPanelResize` remain
available only to older Electron callers. The current renderer divider changes
the persisted `244..720px` panel width locally, and native window edges resize
the fixed application window without changing that panel target. The native
Browser view continues to follow the renderer-measured panel rectangle.
Window bounds persistence and display reconciliation therefore operate on the
ordinary application bounds; there is no panel-specific width or x-offset
reservation, and background artifacts cannot change visible window geometry.

### Tray session shortcuts (ADR tray-session-shortcuts)

- `asterdesk/tray/setSessionPreferences({ sessionMeta, archivedProjectPaths, sort })`
  returns `{ ok: true }`. `sessionMeta` maps IDs to optional boolean `pinned`
  and `archived` flags plus a non-negative safe integer `order`. `sort` is
  `recent`, `created`, `oldest`, `name`, or `manual`; the renderer mirrors the
  sidebar's effective sort. Main validates the payload, strips unrelated
  metadata, and rejects senders other than the current main window. The setter
  is excluded from the local MCP catalog and persists nothing.
- Main emits `asterdesk/tray/event/sessionActivated { sessionId: string | null }`
  after restoring/focusing the window, waiting for post-bootstrap
  `menu/rendererReady`, and checking that the session still exists and is not
  archived. Renderer enters normal session selection, including cross-project
  navigation and unread acknowledgement. A null ID closes search, returns to
  the conversation page, and expands the sidebar for View more. Merely opening
  the menu is read-only.
- Main reads existing Host session/inbox APIs, observes root runtime events and
  successful session/inbox mutations, and combines them with the ephemeral
  organization copy. No host protocol or storage schema changes.

## 13c. Composer input APIs (D123/D124/D197, ADR 0024/0059)

Electron-only channels backing composer autocomplete and file references.
`composer/commands` and `fs/index` are read-only and fail soft;
`composer/pickFiles` opens the unified native picker used by the Composer and
returns a one-shot token; the legacy `composer/pickPhotos` channel remains
available for compatibility but is not exposed by the Composer UI.
`composer/importFiles` and `composer/pasteFiles` write only to the originating
session's Electron-owned scratch directory. None adds a host RPC method or
changes the host protocol version. Renderer-supplied absolute source paths are
never accepted by the picker import channel (ADR 0181).

### composer/commands

```ts
composer/commands() -> { commands: ComposerCommand[] }

type ComposerCommand = {
  /** Slash name typed after "/", unique across the merged list. */
  name: string;
  kind: "template" | "builtin" | "plugin";
  title: string;            // display title (templates: name)
  description?: string;     // template frontmatter / palette title
  argumentHint?: string;    // template frontmatter `argument-hint`
  source?: "project" | "user"; // template provenance
  id?: string;              // builtin/plugin palette id for execution
};
```

Templates load from `<workspace>/.pi/prompts/*.md` and
`~/.pi/agent/prompts/*.md` (project wins name conflicts; short TTL cache).
Without a workspace only user-global templates, builtins, and plugin
commands return.

### fs/index

```ts
fs/index() -> { entries: FsIndexEntry[]; truncated: boolean }

type FsIndexEntry = { path: string; kind: "file" | "dir" };
```

Workspace-rooted relative paths for the `@` menu: `git ls-files -co
--exclude-standard` fast path, ignore-set recursive walk fallback,
directories derived from file paths, 8000-entry cap with `truncated: true`,
short TTL cache per root. Fails closed to an empty list without a
workspace. Fuzzy filtering happens renderer-side.

### composer/pickFiles and composer/pickPhotos

```ts
composer/pickFiles() -> { token: string | null; canceled: boolean }
composer/pickPhotos() -> { token: string | null; canceled: boolean }
```

Both dialogs run in Electron main. The Composer uses `pickFiles` as its single
file/image entry point: it accepts regular files without a type filter, and the
importer classifies each result as an image or file from MIME/extension metadata.
`pickPhotos` is retained as a compatibility channel for older renderer clients.
Directories are not part of the MVP picker contract. When the user selects
files, main stores the native paths against a token bound to the invoking
`WebContents`, with a 60-second lifetime and one-shot consumption. The
renderer receives the token but never receives the selected absolute paths.

### composer/importFiles

```ts
composer/importFiles({ sessionId, token }) -> {
  files: ComposerPastedFile[];
}
```

Electron main consumes the sender-bound picker token, resolves each recorded
path through `realpath`, requires an existing regular file, applies the same
20-file / 64 MiB per file / 128 MiB total limits as clipboard transfer, and
copies the bytes into `<data_dir>/scratch/<sessionId>/pasted/` under a
UUID-backed sanitized name. The token is deleted before import starts, so it
cannot be replayed. The returned `ComposerPastedFile` records are the only
paths the renderer stores or dispatches, so a picker selection cannot leave an
external source path in the prompt or bypass the attachment-root boundary.

### composer/pasteFiles

```ts
composer/pasteFiles({ sessionId, files }) -> {
  files: ComposerPastedFile[];
}

type ComposerPasteFile = {
  name?: string;
  mimeType?: string;
  /** Set for generated large-text pastes so host-owned clipboard history can retain the text. */
  recordHistory?: boolean;
  data: ArrayBuffer;
};

type ComposerPastedFile = {
  path: string;     // UUID-backed absolute storage path
  name: string;     // sanitized original leaf display name
  kind: "image" | "file";
  mimeType: string;
  size: number;
};
```

Electron main verifies that `sessionId` resolves to a durable host session,
limits the request to 20 files, 64 MiB per file, and 128 MiB total, strips
renderer-provided directory components, and writes unique names below
`<data_dir>/scratch/<sessionId>/pasted/` with exclusive-create semantics. The
renderer holds returned paths and kind metadata in transient reference state,
displays `name`, and submits them through `AgentPromptRequest.attachments`.
Main persists image bytes by SHA-256 and adds a path fallback only when the
selected model cannot receive that image as a visual block. Clipboard bytes
never enter the persisted prompt or host agent message as base64.
Invalid sessions and malformed/oversized payloads fail with an IPC error, and
the operation cannot write to the workspace.

### clipboard/recordPaste

```ts
clipboard/recordPaste({ text }) -> { ok: true }
```

This renderer-to-main channel is accepted only from the main application window
and records text already supplied by that window's user-initiated Composer paste
event. It never reads the OS clipboard. Empty text is ignored by the bounded
history store.

### prompt/enhance

```ts
prompt/enhance({
  sessionId?: string | null;
  draft: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
}) -> { enhancedDraft: string }
```

This is an independent, one-shot completion with no session history, tools, or
attachments. Electron main resolves the provider/model and credentials, so the
renderer never receives a secret. Empty drafts, slash-command drafts, missing
models, and provider failures return the common `Result` error envelope.

### speech/getStatus, speech/transcribe, speech/synthesize

```ts
speech/getStatus() -> SpeechStatus
speech/transcribe({ sessionId?, path, mimeType?, language? }) -> { text }
speech/synthesize({ sessionId?, text, voice?, format? }) -> { path, mimeType, dataUrl? }
```

Host speech is independent of chat. Bindings live on `AppSettings.speech`.
Audio bytes never enter the renderer. See spec `20-speech.md`.

### app/openFeedback (D313)

```ts
app/openFeedback() -> { ok: true }
```

Electron Main builds a fixed GitHub bug-form URL
(`https://github.com/sssyq223/AsterDesk/issues/new?template=bug_report.yml`)
and opens it with `shell.openExternal`. Query fields `app-version`, `os`, and
`environment` are filled from Main-owned version info. The renderer cannot
supply a URL. Construction that leaves that origin or template is rejected.
This channel does not cross into host-core and does not change the host RPC
protocol version.

## 13d. Local MCP control API (D370)

AsterDesk can expose a local automation surface for an external Agent without
changing the renderer preload contract or host RPC protocol. The server is
disabled by default and starts only when the Electron process receives:

```text
ASTERDESK_MCP_CONTROL=1
ASTERDESK_MCP_PORT=37123       # optional; defaults to 37123
```

Electron Main binds `127.0.0.1` only and serves Streamable HTTP MCP at
`/mcp`. The selected port may be `0` in tests to request an ephemeral port;
normal desktop configuration uses the default or an explicit local port. The
server uses MCP protocol version `2025-06-18` and supports `initialize`,
`notifications/initialized`, `ping`, `tools/list`, `tools/call`,
`resources/list`, and `logging/setLevel`. `initialize` negotiates `2025-06-18`
or the compatible `2025-03-26` value and never echoes an unsupported client
version. Listen is asserted to be loopback after bind. It accepts the standard
POST transport; GET is handled with 405 because this server does not offer an
SSE stream. Clients poll `pi_session_get` or `pi_agent_status` for turn
progress.

### Connection and authentication

The server creates a 256-bit random bearer token on first use and stores it in
the Electron user-data directory as `mcp-control.token`. It writes the current
connection record to `mcp-control.json`:

```json
{
  "active": true,
  "serverName": "asterdesk",
  "protocol": "streamable-http",
  "url": "http://127.0.0.1:37123/mcp",
  "token": "<redacted>",
  "pid": 12345,
  "startedAt": "2026-09-09T00:00:00.000Z"
}
```

Both files are written with mode `0600` where the platform supports POSIX
permissions. Every request must include `Authorization: Bearer <token>` (the
`X-AsterDesk-Token` header is retained for simple local clients). Requests to
other paths, requests without the token, and methods other than
POST/DELETE/OPTIONS are rejected. The server is stopped before Electron waits
for host shutdown and the manifest is marked inactive.

When an `Origin` header is present, its hostname must be `localhost`,
`127.0.0.1`, or `::1`; absent Origin is allowed for non-browser MCP clients.
After initialization, requests must carry the issued `Mcp-Session-Id` and may
carry `MCP-Protocol-Version` `2025-06-18` or the compatible `2025-03-26` value.
Unknown session ids and unsupported protocol versions are rejected at the HTTP
boundary.

### Tools

The named tools cover the common Agent workflow:

- `pi_app_info`
- `pi_project_get`, `pi_project_list`, `pi_project_open`, `pi_project_clear`
- `pi_session_list`, `pi_session_create`, `pi_session_get`,
  `pi_session_rename`, `pi_session_fork`, `pi_session_delete`,
  `pi_session_configure`
- `pi_agent_prompt`, `pi_agent_status`, `pi_agent_stop`, `pi_agent_abort`,
  `pi_agent_compact`
- `pi_plans_pending`, `pi_plans_resolve`
- `pi_workspace_diff`, `pi_fs_list`, `pi_fs_read`

`pi_control_describe` returns the reviewed operation catalog. `asterdesk_invoke`
accepts an operation id and positional IPC arguments:

```json
{
  "operation": "project/set",
  "args": ["/path/to/project"]
}
```

Only main-process channels registered in the reviewed catalog are available.
The first-version catalog is the project/session/Agent/workspace flow plus
reviewed reads. Secret get/set/delete channels, provider/OAuth/MCP secret-write
paths, settings writes, plugin/marketplace install, window/OS control, and
renderer-only native picker/dialog channels (including `plugin/loadDev`) are
not exposed. Secret-shaped argument fields are stripped before IPC dispatch.
Each catalog entry is tagged `read`, `write`, or `dangerous`; dangerous
generic operations and the named session-delete, session-configure, and
plan-resolution tools require `confirm: true`. That flag is an agent
acknowledgement, not a desktop user prompt. All calls still pass through the
existing IPC handler validation, host permissions, workspace boundaries, and
error model. Both the text payload and `structuredContent` are size-bounded.

The six `session/collaboration/*` operations are first-party-plugin-only: they
require an authenticated plugin tool invocation context, so they appear in
`pi.desktop.listOperations` and are callable through `pi.desktop.invoke`, but
they are excluded from the MCP-visible catalog (`tools/list`,
`pi_control_describe`, and the `asterdesk_invoke` operation enum) and an MCP
caller cannot invoke them.

After successful **mutating** external calls, Electron Main may emit the existing
`asterdesk/session/event/changed` event with additive fields:

```ts
{
  reason?: string;
  projectPath?: string | null;
  selectSessionId?: string;
}
```

The renderer refreshes sessions and applies project/session selection from that
event, so an external Agent can create a session, open a project, or submit a
prompt while the visible desktop follows the same state. A control-server
startup failure is logged and does not prevent the desktop from launching.

## 14. Error Codes — Initial registry (extensible)

| code | Meaning |
|---|---|
| `AGENT_BUSY` | The current session already has a running turn |
| `AGENT_NOT_FOUND` | Session does not exist |
| `MODEL_NOT_CONFIGURED` | No available model |
| `PROVIDER_SECRET_MISSING` | Missing API key |
| `TOOL_DENIED` | Permission denied |
| `TOOL_TIMEOUT` | Tool timed out |
| `WORKSPACE_REQUIRED` | Project directory required |
| `PATH_OUTSIDE_WORKSPACE` | Path out of bounds before an explicit outside-path permission decision |
| `INTERNAL` | Uncategorized internal error |

## Native Pi session routing (ADR 0254)

`asterdesk/session/list` returns both Desktop and native summaries. Each summary
may carry `source: "desktop" | "pi-native"`, capability flags, and a stable
`readOnlyReason`; clients normalize omitted source to `desktop` for backward
compatibility. `session/get`, `session/open`, `session/fork`, `agent/prompt`,
`agent/stop`, and `agent/abort` route opaque `native-pi:` ids to the Node
sidecar. Native file paths never enter renderer payloads.

Native rename/delete/move/revision/configuration/scratch/Plan/Goal/queue/
collaboration operations return an explicit unsupported/invalid-argument error.
`session/fork` for a native id returns `{ session: SessionDetail }` for one new
child JSONL and never mutates the parent; an anchor id that is not a message on
the active branch is `INVALID_ARGUMENT`. The fork response carries the child's
whole projected transcript (`messageStart: 0`, `hasMoreBefore: false`) at full
fork parity, independent of general detail paging. Forking reuses the same
source ownership state list/detail report: an owned idle runtime keeps its
lease, while a live/remote/malformed foreign lease rejects with
`NATIVE_PI_SESSION_BUSY` and a changed owned source with
`NATIVE_PI_SESSION_CHANGED`. Unexpected filesystem failures surface as a
path-free `NATIVE_PI_FORK_IO_ERROR`.
Native continuation refusal codes include `NATIVE_PI_SESSION_BUSY`,
`NATIVE_PI_SESSION_CHANGED`, `NATIVE_PI_PROVIDER_UNAVAILABLE`, and
`NATIVE_PI_PROJECT_UNTRUSTED` plus format/newline/cwd-specific codes.

Native compact and queue push/list reject with `NATIVE_PI_UNSUPPORTED` before
Desktop host/queue access. Queue remove/prioritize continue to take an opaque
host `turnId`, not a session id: native paths never create host queue entries.
Supporting a native queue later requires an explicit source/session contract;
a turn-id prefix is not source authentication.

Native events include `user_message_persisted` with `optimisticMessageId` and a
projected durable `message`. The renderer replaces that submission identity in
live/cache/retained state before normal completion refresh. Identical-text
submissions remain distinct; SDK entry IDs are never rewritten. Desktop event
semantics are unchanged. Native terminal completion follows SDK settlement,
not intermediate retry/compaction loop ends. Native abort never invokes
`replaceSessionMessages` and reloads durable detail after abort returns.

### Provider ordering

`asterdesk/providers/reorder({ id, targetId, placement: "before" | "after" })`
returns `{ ok: true }` and forwards to host `providers.reorder`. The sandboxed
preload permits this channel through the shared IPC registry. Invalid placement
or missing providers returns `INVALID_PARAMS`; configuration and defaults are
unchanged. See [provider configuration](12-provider-config-schema.md).


## Desktop one-shot reminder management

The additive `IPC.invoke.assistantReminder` channel
(`asterdesk/assistant/reminder`) accepts a reminder command with optional
`requestId`. Desktop create requires a stable nonempty request ID; list,
update and cancel do not create a new registration. Only the trusted main window
may invoke this channel. It is not in the plugin/internal invoke map or RACP.
The controller selects the current assistant owner; callers cannot select a
session, ledger path, project or executable action.

Commands: `list`; `create` with text and explicit-offset ISO dueAt; `update`
with id/revision and optional text/dueAt; `cancel` with id/revision. Runtime
validation rejects malformed inputs and unknown properties. Results include
`now`, `timeZone`, `reminders`, and optionally `reminder`/`scheduledFor`.
`AssistantSnapshot.reminders` is additive/optional for older clients.

The existing UI reminder IPC also accepts listReminderCheckIns and
setReminderCheckIn. The latter takes only messageId, checked, expectedRevision
(nonnegative safe integer), and requestId (1-256 ASCII letters, digits, hyphens
or underscores). These commands are not model tools.
The authenticated remote assistant accepts the same mutation and reads the
optional reminderCheckIns snapshot field. Each entry contains messageId, text,
checked, revision and checkedAt (Unix milliseconds); a retained eligible delivery
with no feedback starts unchecked at revision and timestamp zero. An empty array
is authoritative; only absence denotes a legacy service. Remote writes return an
acknowledgement, not a state assertion; read the snapshot to reconcile.

Desktop listReminderSeriesPolicies returns {policies, configurable?: true}; authenticated remote
snapshots expose optional reminderSeriesPolicies. Each entry contains id and
revision of the scheduled occurrence, policyRevision (zero initially), enabled
and timeZone. setReminderSeriesPolicy takes that shape plus action and a
feedback requestId. Main validates the current owner, schedule and time zone,
derives seriesId and fromDueAt, and returns applied, conflict or replayed
in outcome. Remote writes acknowledge with {} and refresh the snapshot.
Missing views grant no authority. The model tool cannot issue these commands.
A retried predecessor with a successor is not a policy target. For enrollment,
dueAt is the original due time even after a retry; deliveredAt is the actual
delivery time.

Host v41 adds assistant.reminderSeriesPolicies {sessionId},
assistant.setReminderSeriesPolicy {sessionId,seriesId,expectedRevision,requestId,
enabled,fromDueAt,timeZone,settings?} and assistant.enrollReminderSeries {sessionId,
seriesId,expectedRevision,messageId,dueAt,deliveredAt,now,timeZone} returning
{applied}. Milliseconds are absolute. Enrollment requires live original chat,
revision zero, eligible due time, and unexpired actual delivery. Automatic
followUp includes timeZone; Main skips enrollment if the configured cutoff
crosses desktop-local midnight and checks zone before claim and append. Revocation fences pending automatic
rounds. One-off follow-ups are independent.

UI and authenticated remote clients may send setReminderFollowUp with the same
messageId, expectedRevision and requestId, replacing checked with operation
(start, snooze, mute or skip). Only start may add relative settings; no client-specified absolute times or session IDs are accepted.
Skip accepts an unchecked, unskipped delivery even without an active policy.
It returns skipped: true on that entry, keeps checked false and checkedAt
unchanged, and stops further prompts for this occurrence only. Until a manual
check-in corrects it, only that correction is accepted at the new revision.
Other entries return skipped: false. Clients hide the skip action when an
older Host omits the field. This is distinct from both
mute (stop prompting) and skippedFirst (a missed notification slot).
Entries may also contain followUp: status (active, muted or finished), nextAt
(zero when stopped), finalAt, cutoffAt (all Unix milliseconds), sent (0-2
reserved slots), optional rounds (1 or 2) and optional skippedFirst (a missed first slot in a two-round window, never a one-round window).

Main maps operation to action in assistant.setReminderFollowUp and supplies
sessionId, now and derived times. Manual start uses action now; automatic
consent uses actual deliveredAt. Default nextAt/finalAt/cutoffAt offsets are
+30/+110/+120 minutes, configurable below. Manual start rejects a window crossing
desktop-local midnight. Snooze replaces
nextAt with now + 10 minutes, strictly before cutoffAt. Mute stops this
occurrence. Feedback shares one revision and request namespace. Completing
ends active follow-up; undo does not restart it. A second start is rejected.

Host-only assistant.claimReminderFollowUp takes sessionId, messageId,
expectedRevision and now. A successful reservation returns round (1 or 2)
and revision before append. At or past cutoff, no round is returned. At or
past finalAt, only round two is reserved. A final-round reservation always ends
the window. Chat IDs assistant-followup:<round>:<id> refer to the original
assistant-reminder:<id>; mutations always target that original ID.
Recurring scheduled reminders may expose seriesId, stable within their owner
across successor IDs. The scheduler assigns it, never the client. A series is
not a check-in target: messageId, revision and follow-up consent remain local
to one delivery. Removing recurrence clears seriesId. In a v1 ledger without
this field resolve retained same-owner predecessor links, without a write on
read or changes to due times, delivery state or registration keys. When a
settled successor is pruned before its predecessor, persist successorPruned
on the surviving predecessor in that same save. It must not schedule another
successor when repairing a previous delivery failure.

The internal assistant.appendReminderFollowUp command takes sessionId,
messageId, expectedRevision (after reservation), now and a completed assistant
message. The Host rechecks the live source, slot, revision and deadline in the
index transaction. A superseded slot returns accepted: false. A transcript-only
write is reindexed without another append; the accepted receipt includes
recovered: true and the original message. No public client can reserve or
append a round through the feedback commands.
Host entries may carry pendingRound (1 or 2) for the current outstanding
chat reservation. Main strips this field from all desktop and remote results.
Indexing the stable message acknowledges that round without advancing the
feedback revision. Repair uses the same ID before finalAt (round one) or
cutoffAt (round two), never reclaims the slot or repeats a native alert, and
ignores superseded, accepted and legacy reservations. A successful repair
emits assistantReminderDelivered with recovered: true. This updates the
open transcript and invalidates mobile state without a toast or system alert.

Main derives the active session and joins only delivered, non-report rows by
exact delivery ID. Host RPC assistant.reminderCheckIns takes sessionId;
assistant.setReminderCheckIn adds messageId, checked, expectedRevision, requestId.
Both return indexed reminder entries without text, including revision zero.
Main intersects these with the ledger, never inferring a missing source is live.
Writes also return applied, replayed or conflict
as outcome. A successful undo retains the revision. Old versions cannot update
state and the same request ID cannot be reused with different inputs. See the
[check-in decision](../../adr/assistant-reminder-check-ins.md).

`AssistantReminder` is the authenticated assistant-only local tool using the
same controller and the tool-call ID as registration key. Both runtime and Host
policy enforce this boundary; model/persona text never authorizes a worker.

After durable Host append, `IPC.event.assistantReminderDelivered`
(`asterdesk/assistant/reminderDelivered`) carries `{sessionId, message}`. This
is not an AgentEvent or a new model turn. The renderer deduplicates by stable
message ID, preserves active streaming/approval/draft state, and never navigates
automatically. Missing an event does not remove the durable chat message.
See [the reminder ADR](../../adr/assistant-one-shot-reminders.md) for ownership,
recovery, cancellation boundaries and local-availability limitations.


### Configurable reminder follow-ups and goal presentation

`AssistantFollowUpSettings` contains `rounds: 1 | 2` and integer `firstMinutes`,
`finalMinutes`, `cutoffMinutes` in `5..720`. One round requires
`finalMinutes === firstMinutes`; two require `finalMinutes >= firstMinutes + 5`;
cutoff requires `cutoffMinutes >= finalMinutes + 5`. Defaults are
`{ rounds: 2, firstMinutes: 30, finalMinutes: 110, cutoffMinutes: 120 }`, not
fixed windows. Only `setReminderFollowUp` operation `start` or series
`enabled: true` may carry `settings`; all other actions/disabling must omit it,
including null. Legacy omission resolves to defaults. Snooze cannot extend
cutoff or cross local midnight. One round emits only final round `2`, including
after early snooze, with `followUp.rounds: 1` and no `skippedFirst`.

Editing an enabled grant requires explicit different settings, current revision
and a replay-safe request ID. Replaying the identical payload is safe; changing
settings under the same ID fails. Replacement/disable atomically terminates old
grant-linked active/pending windows, not manual windows. Only future matching
deliveries use new settings; this occurrence is never restarted.

Host list results expose outer `configurable: true` even empty and entries also
expose it. The phone contract defines `snapshot.checkInsConfigurable`; current
Main list wrapping drops the outer flag and the snapshot producer does not
populate it, so empty-list capability discovery remains unfinished. When
capability is absent, clients must conservatively treat the Host as older:
clients send no settings and retain basic actions without configuration editors.
Phone adds optional `snapshot.timeZone`, reminder `seriesId`/`messageId`, and
feedback `seriesId` in `snapshot.reminderCheckIns`. Desktop shows scheduler time
zone and follow-up timing preview.

Desktop/phone group by owner-scoped stable `seriesId`, never equal text; every
occurrence retains its independent `messageId`. Both distinguish current delivery
from next scheduled item and count completed/skipped/unconfirmed from retained
authoritative feedback, not missing records or lifetime history. Schedule edit/
stop-plan, stop occurrence follow-ups and disable future-series consent are
separate. Editing or cancelling revokes future-series consent and fences its
linked windows; delivered messages and independent manual windows remain intact.

### Scheduled progress report extension

AssistantReminder create optionally accepts reportTarget {sessionId,messageId}
for an exact task receipt dispatched by the current assistant. It uses the same
main-window IPC and assistant-only local tool permissions; it does not grant
transcript access, task execution or a new scheduler. Update/cancel address the
schedule ID and revision; target changes are rejected. Snapshot rows optionally
contain reportTarget, reportContent and reportObservedAt. The report snapshot is
persisted before append and reused for retries. No new IPC event is introduced.
See [scheduled progress report ADR](../../../docs/adr/assistant-scheduled-progress-reports.md).


### Assistant notification display name and cancellation copy

Settings accept optional assistantName, a single-line string of at most 40 UTF-16
units. The role settings form saves it atomically with persona/time awareness;
blank or absent renders as the localized personal-assistant label. It is display
metadata for reminder/report notifications, not a permission source or inferred
persona identity. Identity reset removes it together with persona settings.
No existing persona text, worker title or report body is rewritten.

Successful AssistantReminder cancellation returns optional userMessage with concise
user-facing confirmation. A report cancellation explicitly leaves worker execution
untouched. Internal state enums remain stable machine contracts; assistant replies
must use natural language, not echo these enums. Failed/late cancellation must not
return successful confirmation.

### Fast mode session configuration

Session create/configure IPC accepts optional boolean `fastMode`; summaries may
expose it. Older hosts omit it and default off. Main resolves the stored switch
and `ModelBinding.fastModeAllowed` at launch. The additive field keeps protocol
v11; Rust storage advances to v28. Remote local-command mutation is refused.


### Assistant open identity projection

The existing assistant-open IPC returns { sessionId, projectPath?, assistantSessionIds? }.
Current Main includes a detached list of registered assistant session IDs on both
cold and warm opens. The response follows the existing Host validation and restart
fence; it does not wait for a full scheduled-work snapshot. It adds no task data,
new permission, persisted field or model call. Older consumers ignore the extra
field; a renderer receiving an older response without the field retains the
existing authoritative snapshot fallback for cross-identity unread routing.

## Personal assistant scheduled wake

Program-owned idle chat candidate contract; source changes do not update running
builds. The historical section/IPC names remain stable. See the
[ADR](../../adr/assistant-scheduled-wake.md) for the policy transition.

### Native control IPC

`IPC.invoke.assistantWake` is `asterdesk/assistant/wake`. Its registrar checks
both the main-window sender and `event.senderFrame === event.sender.mainFrame`.
It is not a plugin invoke, model tool or remote control surface. Main resolves
the primary assistant; the renderer cannot choose an arbitrary session.

`AssistantWakeCommand` retains these native commands:

- `{ kind: "wake.snapshot" }`
- `{ kind: "wake.configure"; expectedRevision: number; enabled?: boolean; paused?: boolean; policy?: "idle-v1"; idleMinutes?: number; intervalMinutes?: number }`
- `{ kind: "wake.runNow"; expectedRevision: number; confirmed: true }`

`idleMinutes` defaults to 45 and accepts integers 5..720; `intervalMinutes`
defaults to 120 and accepts integers 5..1440. Enabling requires explicit native
paid opt-in with `policy: "idle-v1"`; neither legacy rule-follow-up nor old
model-scheduled-wake consent is inherited. Configure and Run now compare the
current `expectedRevision` before admission. Stale/uncertain results reload
state, never retry a paid call. Opening or refreshing only reads state.

All return `AssistantWakeSnapshot`: `{ sessionId, state, pending, status? }`.
`pending` retains the compatible `AssistantTaskView | null` type but is always
`null`: there is no appointment. Existing state fields are `enabled`, `paused`,
`waiting`, `silentCount`, `revision`, `day`, `timeZone`, `used` and optional
`lastRunAt`. New optional state fields are:

- `policy?: "idle-v1"`, `idleMinutes?: number`, `intervalMinutes?: number`;
- `cycleChecks?: number`: consumed starts in the current two-opportunity cycle;
- `nextCheckAt?: number`: earliest clock eligibility, not a delivery promise;
- `lastOutcome?: "sent" | "silent" | "skipped" | "failed" | "interrupted"`;
- `lastOutcomeAt?: number`;
- `lastFailure?: { phase: "initial_request" | "tool_followup"; request: number;
  code: string; status?: number; message: string }` for the matching session's
  failed attempt. Request is 1..3, HTTP status when available is 400..599, and
  code/message are canonical allowlisted diagnostics, never provider prose.
  Unknown fields are stripped and summaries are rebuilt at persistence and
  display boundaries. Legacy states without details remain readable. A new
  started check or nonfailure outcome clears details; switching sessions hides
  the old session's details. The panel expands details locally, without a paid
  request, and refresh never retries the failed check.
  For `INVALID_RESPONSE` only, a recognized optional `reason` identifies the
  validation branch; optional `stopReason` is the normalized fixed enum, `endTurn`
  is boolean, and `textChars` is the nonnegative safe-integer joined text-block
  length (before JSON decoding). See the runtime failure contract. Unknown reason
  values remove validation metadata, malformed optional values are stripped,
  and `false`/zero remain valid. No parser prose, response text or reasoning is
  accepted. Existing generic records require neither new fields nor migration.

State timestamps are epoch milliseconds. Optional status is `disabled`, `paused`,
`waiting`, `exhausted`, `daily_limit`, `quiet_hours`, `busy`, `no_owner` or
`scheduled`; `scheduled` means program eligibility, not a model reservation.
New optional fields preserve historical read compatibility, not old consent.

Each trusted Host owner receipt starts a fresh two-start cycle and clears
waiting, not cooldown, daily usage or manual pause. Silence/error/started abort
consume a start; busy skips are free. A visible reply waits for another trusted
owner input. Automatic starts require local 08:00 inclusive to 22:00 exclusive,
at most four starts per local day, the full idle window and interval cooldown.
A new day does not revive an exhausted cycle.

Run now requires `confirmed: true` and no pending appointment. It bypasses the
automatic hours/day quota and idle/cooldown clock only. Off, pause, waiting,
exhaustion, busy, no trusted owner and identity/input fences still block it.
A manual start counts toward the cycle and `lastRunAt`, not automatic day usage.
No generic task-control, plugin, remote or model path bypasses confirmation.
Pause/off aborts in-flight work and leaves no pending item. Enable/resume/settings,
restart and system resume rearm a full idle window without resetting quotas or
replaying a paid start.

`AssistantProposeTask` retains omitted/`mode: "execute"` behavior. Its schema no
longer advertises wake scheduling; the controller rejects legacy `mode: "wake"`,
`wakeAction` and `prompt` inputs. Historical wake row types remain readable for
ledger compatibility only. Ordinary explicit `AssistantReminder` requests,
including cross-day reminders, keep their existing authorization and require no
extra wake confirmation, even while idle chat is paused/off.

### Private Host publication RPC

These methods are authenticated Main-only operations, not public plugin/remote
APIs. Host independently verifies a live, projectless assistant identity.

- `session.wakeContext({ sessionId }) -> { ownerSeq, latestOwnerSeq, historyRevision, messages }`
  reads bounded current conversation and trusted fences. `ownerSeq` is the
  validated session receipt sequence; `latestOwnerSeq` is the Host-wide owner
  watermark. `historyRevision` is an opaque revision of bounded history.
  Main's `readAssistantIdleContext` separately calls `session.listOwnerInputs`
  with `afterSeq: ownerSeq - 1, limit: 1`, verifies receipt sequence, owner origin
  and matching complete nonsynthetic owner message, then derives its internal
  `ownerReceivedAt` from the receipt's `createdAt` in epoch milliseconds. This
  timestamp is not an added `session.wakeContext` wire field. Missing trusted
  receipt/time blocks paid admission; assistant/tool/synthetic timestamps or a
  `role: "user"` row alone cannot supply it.
- `session.appendWakeMessage({ sessionId, expectedOwnerSeq, expectedReceiptSeq,
  expectedHistoryRevision, message }) -> { delivered: boolean, message?: UiMessage }`
  atomically checks input, history, idle/queue state, identity and deduplication.
  Pass the context's `latestOwnerSeq`, `ownerSeq` and `historyRevision` unchanged
  as the corresponding expected fences. History edits/deletions invalidate drafts
  even when owner receipts are unchanged. `message` must be complete assistant
  text with an `assistant-wake:` ID, no `sessionMessage`, and bounded content.
  Stale fences, busy state or duplicate IDs yield `delivered: false`; invalid
  identity/payload is an error. Lost acknowledgement never replays paid work.

Main rechecks local consent/generation fences immediately before append; Host
owns atomic input/idle publication. Successful append is an assistant message
only: no owner-input receipt, ordinary turn, completion callback or notification.
The renderer publishes delivered messages through the session runtime: update
its bounded transcript cache, any existing retained pane and the matching active
transcript by message ID, without creating a live turn or retaining unseen panes.
A new delivery revokes older history/prefetch reads without clearing pagination,
hydrated bodies or reading views. If that read still owns the selected session's
latest-page entry, it hands off to a fresh authoritative read under the current
navigation intent; cold history must not remain closed behind the delivered row.
Duplicate delivery does not revoke newer reads. The runtime retains at most 256
delivery identities across subscription recreation, preventing a recent replay
from resurrecting a row after an authoritative edit/delete. Subsequent history
may still replace, edit or delete delivered rows; the cache is not a permanent
union with old history.
The internal runtime `assistant.wake` retains input `wakePrompt`; model output
is strictly `{ text: string | null }`, never `nextWake`. Native usage/accounting
and typed error metadata remain separate and survive discarded output.
Schema 49's retired rule-follow-up sender remains disabled. See
[runtime](02-agent-runtime.md#personal-assistant-scheduled-wake) and
[testing](../../assistant-scheduled-wake-testing.md).
