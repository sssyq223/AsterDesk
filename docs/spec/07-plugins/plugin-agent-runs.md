# Isolated plugin agent runs

## Scope

`pi.agent.run` is an optional, plugin-process-only capability separate from
`agent.complete`. Each run starts a fresh, bounded Node agent process with only
its explicit ordered user/assistant messages and optional system prompt. It
never activates the current chat, Plan, Goal, experts, extensions, memory or
skills. Existing completion and ordinary chat behavior do not change.

The first delivery supports model turns, explicit native file tools, events,
background execution and controls. Session persistence/import, attachments,
plugin/MCP tools, delegated agents and implicit context are deferred. Unknown
fields and unsupported tools are rejected rather than silently ignored.

## Permissions and file authority

All three grants are high risk and must be declared and approved separately:

| Permission | Authority |
| --- | --- |
| `agent.run` | Spend model quota using explicitly supplied context |
| `agent.run.project` | Read/search the captured local workspace with requested native tools |
| `agent.run.project.write` | Mutate that workspace with requested Write/Edit tools |

`agent.complete`, ordinary filesystem grants, `session.read`, project-root
handles and caller-supplied IDs do not grant any of these powers. Tools default
to `[]`; supported names are exactly `Read`, `Glob`, `Grep`, `Write`, `Edit`.
`permissionMode: "readOnly"` or `scope.readOnly: true` restricts authority and
rejects requested Write/Edit tools. `acceptEdits` never grants write access.

Main captures the loaded owner, workspace and activation revision. Rust issues
an opaque in-memory lease after checking the installed enabled plugin and
approved grants. Every tool request is checked again against that lease,
immutable workspace, allowed names and live grants. No ordinary session is
created to borrow its permissions. `scope.paths`, if supplied, contains one
existing directory inside the captured workspace and narrows the tool root.
Outside paths, sensitive/protected directories and links cannot expand it.
No shell, process, desktop, network, plugin or MCP tool is admitted.

The native executor retains Read/Edit line anchors and per-run edit history.
Concurrent runs never share edit receipts. Revocation, expiry, unload, crash
and shutdown cancel owned work; a worker permit is held until its actual
execution has settled. The process is an isolation/lifecycle boundary, not an
OS sandbox for trusted host code.

## Input and result

The exported SDK types in `packages/plugin-sdk/src/plugin-run.ts` are the public
shape. Required start fields are `modelKey` (`providerId/modelId`) and 1–512
ordered messages with roles `user`/`assistant` and nonempty string content.
Messages total at most 200,000 characters; system is at most 32,768 characters.
`agentId` is an optional workflow label, not a durable agent/session identity.
Only `mode: "agent"` is supported. The requested provider/model remains bound
through the run; no fallback to another model or chat credentials is allowed.

- `maxTurns`: integer 1–32, default 8.
- `timeoutMs`: integer 1–300,000, default 120,000; includes queueing and pauses.
- `maxTokens`: positive safe integer, cumulative reported token ceiling.
- `thinkingLevel`: an explicitly supported level for the selected model.
- `background: true`: return `PluginRunStatus`; otherwise await terminal result.

Results contain `runId`, text, terminal reason, turn/tool counts and aggregated
usage. Explicit zero usage is valid; absent provider usage sets `incomplete`.
Errors are sanitized codes/stages, never raw provider responses or credentials.
A normal model stop completes only when no native tool calls remain. Limits,
denial, failure, cancellation and timeout remain distinct terminal reasons.

## Status, events and controls

Runs are bound to the exact loaded plugin instance, not just its textual ID.
`{action: "status", runId}` returns the owner's snapshot. Foreign or old-owner
IDs return `NOT_FOUND`. Statuses are `queued`, `running`, `paused`, `stopping`,
`finished`; only a finished status contains a result. The host retains at most
32 finished snapshots per loaded owner; unloading removes them. These are not
durable sessions and do not survive app restart.

`onEvent` receives run-tagged `state`, `text`, `turn` and `tool` events. Callback
exceptions do not interrupt execution. No delegate event is emitted in this
stage. Pausing is cooperative: an already-dispatched model/tool may settle,
but no next model/tool dispatch proceeds until resume. A pause request is not
a claim that an in-flight write has been rolled back. Stop aborts the run;
`stopping` remains until cleanup finishes. Late output cannot revive it.

`{action: "send", runId, messages: [{role: "user", content}]}` queues explicit
follow-up input and returns `acceptedMessageIds` in order. Acceptance is not a
model-dispatch receipt. At most 32 follow-up messages and 64 KiB of cumulative
serialized UTF-8 message batches (including host-generated IDs) are admitted per run.
Terminal results report known accepted IDs that did not reach model dispatch
in `undeliveredMessageIds`, with `pendingMessageCount` equal to that list's length.

Admission is bounded to 8 starts per rolling minute per plugin, 8 outstanding
runs per owner, 32 outstanding globally, 2 active workers per owner and 8
active workers globally. Queued pauses do not consume a worker. Paused active
runs retain their worker, and all runs retain their original deadline.

## Validation

Use isolated temporary plugins/workspaces and offline fixtures. Required
acceptance covers the plugin-process API, explicit roles, model → native Read
→ line Edit → next model → final output, status/events/controls, revocation,
owner isolation, traversal/link/protected paths, bounds, child failure and
unload. Never attach a user profile or call a paid model to validate this API.
