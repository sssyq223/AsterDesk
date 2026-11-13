# Managed background process tool

Status: Accepted (2026-11-11)

## Context

Bash owns a one-shot process tree. On Windows its kill-on-close Job also
terminates descendants after successful command completion, so a server started
with Start-Process can listen briefly and disappear when the tool returns.
Detaching through WMI loses lifecycle management and is not the product API.

## Decision

Add the builtin Agent-mode `Process` tool with start/status/logs/stop/list.
Rust host-core owns a session-scoped registry and the existing hidden shell
runner/Job or process-group ownership. A supervisor holds that ownership after
the launch RPC returns. Start uses the configured shell, existing permission
gate, admission gate and shell-identity validation. It requires a foreground
command. No arbitrary PID targeting, caller-supplied session ownership, or
breakaway flag is exposed.

Accepted launches survive AI turn completion/cancellation and session switches.
Explicit Process.stop, command exit and host exit terminate the owned tree.
Cancellation before launch acknowledgement still prevents or reaps the launch.
Normal Bash cleanup remains unchanged. This first version does not survive app
restart and does not implement OS services or automatic restart.

The returned processId is the stable handle for this host lifetime; pid identifies
the supervised runner, not necessarily the server child. Running means launch
succeeded, not that an endpoint is ready. Readiness is explicitly not_checked;
the agent must verify logs and the actual endpoint before claiming readiness.

## Bounds and compatibility

At most four active commands per session and sixteen per host; at most sixty-four
registry records, evicting only terminal records. Each stream retains a 64 KiB
memory tail and a wrapping 1 MiB scratch log. Log reads return at most 64 KiB per
stream (16 KiB default). Logs are diagnostic tails, not a lossless archive.
Process permissions are high-risk like Bash; all actions are Agent-mode only.
Existing Bash payloads, cancellation and timeout behavior are unchanged.

## Validation

Registry tests use real isolated commands and an ephemeral listener. RPC tests
cover durable mode, shell mismatch, pre-start cancellation, and removal of launch
cancellation ownership. A Windows binary integration test exercises the actual
hidden runner and verifies listener survival after RPC/turn cancellation, explicit
stop and host EOF cleanup. No production session or application is terminated.

## Finite-task completion follow-up (2026-11-13)

Returning from Process.start previously ended supervision from the model's
perspective: a finite test could finish without another model turn. Add explicit
`purpose` selection, default task, with service opt-out for persistent servers.
The Rust registry retains completion notices until the desktop adapter admits
them through the existing Agent Host queue, then acknowledges them. Polling the
bounded host outbox avoids a notification-before-bridge race and retains failed
admissions. This reuses queue serialization, permissions and busy/idle behavior
instead of adding a second agent execution loop. Records remain host-lifetime;
full-app crash recovery is outside this process tool's contract.
