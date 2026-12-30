# ADR: Host RPC deadlines

- Status: Recorded implementation decision, original approval status unstated

## Context

An abandoned client wait can leave a request occupying a scarce Host slot.
Increasing concurrency would let more abandoned requests accumulate. A single
short deadline would also cut into command execution and permission prompts.

## Decision

Give ordinary requests a Host deadline just beyond the default client wait.
Budget timed tool calls separately and preserve untimed tool semantics.
Signal the exact registered tool invocation on expiry. Let the owner finish
review, audit and release of execution capacity even after the RPC retires.

## Consequences

The additive HOST_RPC_TIMEOUT error uses the existing JSON-RPC envelope.
Older clients can display it as a generic error. No version or data migration
is required. Only explicit capacity rejection permits automatic retry.
Deadlines are cooperative. Synchronous operating system calls may finish
later, which is why native file work must run off the RPC executor.
