# Session experts: declaration, persistence and execution

A plugin may contribute up to 16 experts with up to 16 versions each. Use
`schemaVersion: 1` and the SDK `PluginExpertContrib` type. For example:

```json
{
  "schemaVersion": 1, "id": "demo.review", "name": "Review", "version": "1.0.0",
  "main": "index.js", "permissions": ["agent.expert"],
  "contributes": { "experts": [{
    "id": "review", "label": "Review", "latest": "v2",
    "versions": { "v1": { "prompt": "Review changes." }, "v2": { "entry": "review.mjs" } }
  }] }
}
```

Include the referenced files in the package. SDK validation checks identifiers,
version references, role grants and resource limits. DevKit and host validate
package paths and assets, including retained versions. A private HTTP MCP
endpoint must match `net.domains` or declare `net.anyHost` (not a blanket
metadata-host exception). `agent.expert` and `net.anyHost` require separate
explicit approval, including development loads and upgrades. Neither permits
execution or adds network access. A declaration is never a renderer extension.

## Internal host contract

- `experts.createSession` accepts ordinary local session options and a strict
  `binding: { pluginId, expertId, boundVersion }`. The current, enabled,
  in-scope plugin must still be approved and its validated declaration must
  identify that version as `latest`. A stale choice or unavailable expert rolls
  back creation. The response is `{ session }` like `session.create`. There is
  no operation to attach to or switch experts on existing history.
- `experts.resolve({ sessionId })` checks availability, grants, package and
  current project again. `unbound` has no binding. `exact` returns the binding
  and `latestVersion` even if a newer version exists. `upgraded` indicates the
  pinned version disappeared and reports the proposed latest version **without
  writing**. `unavailable` keeps the binding and reports a reason. History and
  mode survive revocation, disablement, removal and reinstall.
- The desktop can read resolution metadata. The unrestricted creation RPC
  and the turn prompt are not exposed to plugins or the renderer.
- Host-only state verifies the full binding and session visibility. Each
  session has 512 JSON keys and 256 logical files at most, with a shared
  10 MiB value and file payload budget. There is no physical path or generic
  storage RPC. See [data storage](../03-runtime/04-data-storage.md).

An unbound personal-assistant session resolves without expert instructions;
registering it as an assistant never grants expert execution. A bound assistant
is rejected, as are native/remote expert execution requests.

## Local desktop selection and execution

Choose an expert beside New Chat to create a new, version-bound local chat.
Ordinary creation, existing history, mode and permission controls are unchanged.
The picker hides empty results and failed reads without previously loaded
choices. A transient catalog failure preserves existing choices and offers
retry inside the picker; it never creates a new sidebar control by itself.
The composer shows expert identity, version and read errors only after a binding
has been resolved for that session. A failed initial read or an unbound session
does not add an expert notice to ordinary chats. Background refresh on focus
and plugin changes remains active, and read failures remain logged.
Missing versions and unavailable plugins block sending without changing history.
Retry after restoring the plugin, grant, project scope or retained version.

- `sessionExpertsList` maps the selected path to a registered project ID.
  Unknown paths yield no candidates, never a global fallback. `experts.list`
  returns only approved, active and supported latest versions. A choice has
  `binding`, `label` and optional `description`, never prompt text.
- `sessionExpertCreate` forwards only normal creation metadata and the binding.
  `experts.createPromptSession` checks the current latest and project again
  before creating the bound session. `sessionExpertResolve` reads the saved
  identity through `experts.resolve`; resolution does not grant execution.
- Use a nonempty `prompt`, a validated package `promptFile`, a JavaScript
  `entry`, package-local `skills: string[]`, or `privateMcpServers` (the existing
  SDK MCP server declarations). JavaScript `privateTools` and commit `checks`
  require an entry. Version-local `subagents` and `roles` are supported without
  an entry. Unsupported base modes still prevent activation.
- `experts.forTurn` validates the actual session, activation, grants, package
  and pinned version. Only an explicit null expert means ordinary operation.
  A retained older version still runs. Removal, revocation or a failed read
  must not continue as an ordinary session or silently select a newer version.
  Expert instructions apply to the primary only, not to child system prompts,
  history, or a persisted context overlay.

## Executable experts

A managed local primary in Agent mode may load all admitted expert resources.
Plan and Goal may start a checks-only executable lease: no private tools, Skills,
MCP servers, subagents or roles. Prompt-only experts never need another process.
Approved Goal execution switches to Agent mode and retains both `delivery` and
`goalStage` checks, alongside normal Agent private resources. Ordinary Agent
turns admit only `delivery`; Plan admits `planDraft`, and Goal negotiation admits
`planDraft` and `goalStage`. Approval remains the existing user-owned boundary.

An approved plugin is trusted Node code: the separate process isolates failures,
not OS access.
It receives no resident `pi` bridge. Export named functions and a `tools`
object or a default object with the same members. Each declared tool must
exist. For example, declare `count` in the version's `privateTools`:

```js
let counts;
export async function onActivate(ctx) {
  counts = await ctx.state.auto("counts", { n: 0 });
}
export const tools = {
  async count(args, ctx) {
    counts.n++;
    await ctx.state.flush();
    return String(counts.n);
  },
};
```

`ctx` exposes `sessionId`, `binding` and private JSON `state`. Await `get`,
`set` and `delete` for explicit access; writes await host acknowledgement.
`auto` observes nested edits and coalesces dirty keys in the expert process
on a 200 ms timer. Each batch of at most 64 changes is one Rust transaction,
not a second deferred host cache. `flush()` waits for pending writes. Flush
critical changes explicitly: a crash, cancellation or timeout can lose any
unacknowledged writes. A timer interval is not a durability guarantee.

One process serves one active session, including when two sessions pin the
same version. Successful turns flush before starting the five-minute idle
timer. Graceful retirement calls optional `onDeactivate(ctx)` and flushes;
forced termination need not run it. Restore from state in `onActivate` after
restart, not from module globals or open handles. Disabling or removing a
plugin, changing its scope, or losing authorization invalidates execution.

Installation approval is not tool approval. Every private call goes through
host permission policy (at least medium risk, with normal session decisions)
and a fresh binding check before dispatch. Normalized tool result text is limited to 1 MiB.
Activation, execution, flush and deactivation have separate deadlines of
10, 60, 5 and 3 seconds respectively. A failed instance is not silently
replaced by the resident plugin or an unbound chat.

### Logical UTF-8 state files

`ctx.state` also exposes `readFile(name): Promise<string | undefined>`,
`writeFile(name, content: string): Promise<void>` and
`deleteFile(name): Promise<void>`. Rust owns these logical UTF-8 files in the
existing SQLite `session_expert_files` table; they are not operating-system or
workspace files, and require no database migration. Every RPC checks the exact
`sessionId`, `pluginId`, `expertId` and `boundVersion`, session scope and current
authorization. The caller cannot override the process's session or binding.

Names must be valid plain logical names of at most 128 bytes, not paths. The
existing cap of 256 files and shared 10 MiB KV/file payload budget still apply.
`readFile` returns `undefined` for a missing file, unlike missing KV `get`, which
returns `null`. Empty strings are retained. Deleting an absent file is a no-op.
File and KV namespaces are independent: a file and a key may share a name.

File operations use the same operation queue as KV state. `writeFile` and
`deleteFile` resolve only after an explicit Host acknowledgement; `flush()` also
waits for queued file writes and deletes. Rejections remain observable. Only
acknowledged data is durable across crash or forced termination; restore it in
`onActivate` alongside KV state after idle recycling or restart.

### Private JavaScript tool results

`ExpertPrivateToolHandler` accepts a return value of `unknown` or
`Promise<unknown>`. Strings pass through unchanged. For a non-array object with
a `content` array, keep blocks whose `type` is `"text"`, convert each with
`String(text ?? '')`, discard empty strings and join the remaining strings with
`\n` if any remain. Otherwise use `JSON.stringify(value ?? null, null, 2)`.
Thus top-level `null` and `undefined` become `"null"`; a content array without
nonempty text uses the JSON fallback, not an empty result.

Top-level functions or symbols, and JSON serialization errors (for example,
cycles or BigInt), reject the call rather than becoming successful text. Handler
errors and cancellation retain their existing behavior. Normalization happens
inside the expert process; only the existing `{ text }` response crosses the
runtime boundary. The existing 1 MiB UTF-8 output budget applies to the normalized
text, with no new structured-result protocol or budget bypass.

## Local primary commit checks

Declare `"entry": "review.mjs", "checks": [{ "id": "quality", "appliesTo": ["delivery"] }]`
on the expert version. Export a matching `beforeTurnFinish` handler in the
entry's `checks` map. `appliesTo` is a nonempty unique list of `delivery`,
`planDraft`, and `goalStage`. Delegates and ordinary sessions are not check targets.
Do not use a check as tool approval. It cannot roll back tool side effects.

- `delivery` checks the Agent primary's final assistant text.
- `planDraft` checks exact `SubmitPlan` / `SubmitGoal` title, Markdown and approval
  question before `plans.submit`. Acceptance does not skip artifact hashing,
  proposal validation, user approval, or the exclusive task slot.
- `goalStage` checks the Goal primary's `CompleteGoal` summary and criterion
  evidence before durable completion. The host still audits the approved goal,
  required evidence, live execution and completion transition.
- Context includes `surface` and `candidate`. `assistantText` and
  `candidateDigest` are always present; plan drafts add `planTitle`,
  `planMarkdown`, `planQuestion`; goal completion adds `stageSummary` and
  `stageArtifacts` (criterion ID to evidence). These are pending inputs, not
  proof that the host accepted the mutation.
- Digests bind the surface and exact candidate fields; goal criterion ordering
  is canonical. The Agent delivery digest remains backward-compatible.
  Confirmation replies and successful checks cannot cross surfaces/candidates.

```js
export const checks = {
  quality({ candidate, confirmationReply }) {
    if (!candidate.assistantText.includes("Sources:")) {
      return { action: "revise", message: "Include a Sources: section." };
    }
    if (!confirmationReply) return {
      action: "requestConfirmation",
      confirmation: {
        title: "Deliver the report?", summary: "The source list is present.",
        actions: [{ id: "send", label: "Deliver" }, { id: "stop", label: "Stop" }],
      },
    };
    return confirmationReply.actionId === "send"
      ? { action: "accept" } : { action: "blocked", reason: "Delivery declined." };
  },
};
```

- Checks run in declaration order. Successful checks are cached by check ID and
  surface-separated candidate digest for this turn only. Changed inputs are
  checked again. The last 32 attempts carry bounded reason/evidence summaries.
- `revise` keeps the same turn and privately supplies the draft and feedback
  to the model. Only the reminder survives a mid-turn checkpoint. Checked
  assistant text is buffered until disposition; rejected drafts and private
  feedback are not transcript events. `blocked` ends delivery with an error.
- Hook errors, missing handlers and invalid decisions block by default.
  `required: false` tolerates check execution failures, not explicit blocks.
  `timeoutMs` is a positive integer, default 30000, bounded to 1000..120000 ms.
- `requestConfirmation` pauses for a human even in Auto. Provide a title,
  summary, optional display-only relative `previewFilePath` and 1..8 uniquely
  identified actions. Only `allowNote: true` permits a note (4096 UTF-8 bytes).
  An answer re-enters the same check for that candidate, not automatic acceptance.
  The human wait is separate from the hook timeout. Eight consecutive requests
  without a terminal decision fail closed. Every 256 revisions the host asks
  whether to continue or stop; `revision_loop_guard` is reserved.
- The composer keeps Stop and queueing available but prevents steering while
  waiting. A reload can recover a live card. After Stop, turn end, lost authority
  or host restart, an interrupted card can only be dismissed. Replies are never
  replayed as future consent. Stopping also removes the pending checked draft
  from conversation history without removing later system-state updates.

## Private Skills and MCP leases

Skills-only and MCP-only experts require neither instructions nor a JavaScript
entry. Main issues a new opaque invocation capability for each live local Agent
turn. The primary and explicitly authorized local roles receive only their own
Skill summaries and discovered private tool schemas; package paths, server configuration, settings, environment and headers
stay in Main or the confined MCP child. Private resources never enter shared
plugin catalogs, persisted resource overlays, ordinary delegates, assistants, native or
remote runtimes, or compaction requests. Plan and Goal retain instructions and
checks-only leases; they do not acquire these private resources.

Skill IDs are invocation-local `expert:<index>` values. The owning runtime internally
adds its role capability to Skill reads. Rust checks the current session, project,
activation, grants, exact binding/version, Agent mode and live turn at access.
Reads remain package-local UTF-8 and at most 256 KiB. A changed or revoked
authority rejects late responses instead of publishing them.

MCP uses the existing server validation, setting references, explicit egress
policy and confined client, never the resident/global registry. Trusted defaults
and stored settings resolve in Main. Every call invokes host approval at medium
risk and rechecks authority before dispatch and after completion. Discovery
is frozen per lease (at most 128 tools, each entry at most 64 KiB); disconnection
fails the lease rather than reconnecting a changed catalog under old approvals.
Errors and audits omit server-supplied diagnostics that could contain secrets.

Stop, clear, session disposal, plugin revocation/removal, runtime replacement and
shutdown retire the owned clients; completed turns also close all MCP clients.
Late discovery or results cannot revive a closed lease. Mixed JavaScript/MCP
experts still flush and reuse the JS process with the existing five-minute idle
clock; the next turn rediscovers MCP using new clients and a new capability.

## Expert roles and local Task delegates

`roles` grants version-private `tools` (declared JS names), `mcp` (server IDs)
and `skills` (package-relative paths) to `main` or a declared local subagent.
Omitted or empty `roles` preserves the main role's full declared access. With
any role entry present, main gets only `roles.main`; omission means no private
access. A local role receives the union of `roles[name]` and its inline grants,
never implicit main access. Built-in host tools still obey normal host policy.

```json
{
  "skills": ["audit.md"],
  "roles": { "main": {}, "auditor": { "skills": ["audit.md"] } },
  "subagents": {
    "inheritGlobal": false,
    "local": [{ "name": "auditor", "description": "Audit a change",
      "prompt": "Check the change using your private manual.",
      "builtinTools": ["Read", "Glob", "Grep"] }]
  }
}
```

`subagents.inheritGlobal` defaults to true. False hides ordinary agents from
both Task discovery and invocation. Local role names must not collide after
normalization with visible ordinary agents or other roles. `builtinTools`
defaults to Read/Glob/Grep; an empty list means none. Only assignable built-in
tools are accepted; wildcards, plugin/MCP inheritance, recursive delegation and
user-interaction tools cannot expand access. Explicit model and thinking
preferences use the existing delegation model authorization and fallback rules.

Main creates separate opaque capabilities for main and each local role on each
turn. It derives the role from the capability, checks membership, and supplies
the trusted role to Rust `experts.approveTool` / `experts.readSkill`. A model's
role or capability arguments are never authority. Rust independently checks
live turn, binding, role grant and approvals; pending approvals revalidate before
execution. MCP discovery skips servers granted to no role. Paths, settings and
transport configuration stay in Main; private catalogs never become shared tools.

Local roles use Task/TaskWait/TaskStop, but their authority belongs to the parent
invocation: parent Stop/end/replacement cancels them and rejects late results.
Unlike ordinary background tasks, these delegates cannot resume or checkpoint
private context. A later turn must create a fresh Task with a fresh grant.
Ordinary background tasks retain their existing cross-turn behavior. Public
reports and status remain visible without persisting capabilities. Role message
and tool events are not forwarded to the parent event stream or appended to
runtime history, checkpoints, the persistence outbox or durable transcripts.
Child-only instructions, private Skill bodies and tool catalogs are not inherited
by the parent; only its requested final report is returned. Plan/Goal retain
primary instructions and commit checks, with no private role execution.

## Expert SDK compatibility helpers

defineExpert(module) is an identity helper; existing expert objects and module
loading remain supported. ExpertModule, ExpertPrivateToolHandler,
ExpertRuntimeContext and ExpertSessionStateApi are compatibility exports.
Context adds direct pluginId, expertId, version, and optional workspacePath,
signal and readWorkspaceFile(relativePath). Existing sessionId, binding and
state.auto remain available. Cancellation prioritizes hard termination;
AbortSignal delivery is best effort.

state.list() returns this binding's persisted and pending automatic-state keys,
not values or another session's keys. It uses a read-only Host query without a
schema migration. Missing state.get results remain null.

readWorkspaceFile reads UTF-8 text only under the authorized local workspace
and the expert version's declared read paths. Desktop explicitly protects its
data directory. Traversal, symbolic/hard links, sensitive/protected paths,
non-files, remote workspaces and files over 1 MiB return no file. Bindings,
invocation liveness and authorization are checked before and after reading.
Existing process isolation and session-owned state remain unchanged; this does
not add a resident plugin bridge or an operating-system sandbox.
