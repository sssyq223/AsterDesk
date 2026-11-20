# Session-scoped agent sidecar processes

- Date: 2026-11-18
- Status: Accepted for implementation in feat/git-repo-ui

## Context

Repeated V8 fatal OOM exits in the shared desktop agent sidecar interrupted all
active sessions. Two observed exits followed image tools; that correlation does
not establish the sole source of retained heap. Image tool results were also
serialized into redundant display/estimation strings.

## Decision

Use a desktop SessionSidecarPool with one independently spawned Node process per
loaded session and a separate control transport for sessionless configuration.
Replay configuration and restore durable context when recreating a worker, never
replay a prompt or tool action automatically. Bind host requests and notifications
to the worker's owning session. Scope unexpected-exit cleanup to that session.
Release idle workers only after runtime lifecycle checks establish no pending work.
Preserve the direct transport for existing headless/native contracts.

Avoid serializing image Base64 into display-only tool text or unused token-estimate
strings. Preserve structured image results and user originals. Compaction request
size estimation counts image data without allocating its JSON copy, preserving
the existing sizing formula and capacity decisions. Cache identity checks and
actual model request construction remain unchanged.

## Consequences

One worker's fatal OOM no longer requires restarting healthy session workers.
Independent heaps increase process overhead; machine-wide exhaustion and shared
host/main failures remain possible. This first version is not a global memory
budget scheduler. Existing historical records are not rewritten. Image retention
and request peak allocations still require measurement during long workloads.

## Verification

Real stdio child-process tests cover A crashing while B retains its PID and keeps
serving requests, A recreation without prompt replay, scoped notifications and
host identity checks, startup failures and safe idle lifecycle behavior. Runtime
and persistence regressions verify image data survives without a redundant text
copy. Electron probes and manual test launches must use independent business and
Chromium profile directories. Live provider endurance is separate from fake-worker
fault injection and must not be described as tested unless actually exercised.
