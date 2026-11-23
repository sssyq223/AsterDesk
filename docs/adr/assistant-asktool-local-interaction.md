# ADR: Assistant asktool is local interaction, not execution

- Status: Accepted
- Related: [ADR 0077](0077-asktool-interactive-multi-question-flow.md)

## Context

The assistant prompt already recommends generic comparison cards through
`asktool.optionDetails`, but its runtime allowlist filtered out the built-in
question tool. The existing event queue and Composer already render these
requests through AskToolCard and the shared QuestionCard, including assistant
presentation. Adding another renderer or a Host execution capability would
expand the surface without fixing a missing UI path.

## Decision

Allow the exact `asktool` name as a separate runtime-local interaction
capability, alongside the existing management allowlist. Expose it in the
coordinator's initial tool catalog; no ToolSearch activation is required.
Keep Host `tools.execute` policy and durable assistant identity checks unchanged.
The built-in tool emits `asktool_request` and waits locally. Renderer answers
travel through `asterdesk/agent/askTool/resolve` to sidecar `asktool.resolve`,
which resolves only the matching runtime session and pending request.

Comparison details retain the existing bounded schema and safe URL handling.
A selected label is a preference, never permission to buy, book, pay, dispatch,
or execute a command. Executable tools and lookalike names remain denied.
Assistant dispatch-yield logic remains restricted to accepted SessionTask
receipts; an asktool answer does not qualify as a dispatch receipt.

## Consequences and verification

No IPC, persistence, or renderer contract changes are required. Runtime tests
cover the real coordinator tool catalog, rich request/resolve payloads,
cross-session and repeated-resolution rejection, and denied execution tools.
Reverse-RPC tests keep asktool denied at the Host execution boundary. Desktop
component tests drive the real event reducer, Composer, shared question card,
and interaction reducer with an isolated IPC transport; background requests
remain session-scoped and completed cards are removed. Existing question-card
interaction tests use the complete shared exports, including choice validation.

Native desktop/model-driven E2E remains a separate validation step. The shared
E2E catalog update belongs to the coordinating task, not this isolated change.
