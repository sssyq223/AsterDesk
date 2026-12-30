# ADR: User-invoked composer transforms

- Status: Accepted

## Context

A plugin that can propose a line for an empty composer does not need to read
unsent messages. An automatic send hook or a live draft subscription would
expose private text to every installed rewriter and complicate send recovery.

## Decision

Use a separate medium-risk grant and a host-rendered action. Only a user
invocation passes the current draft string to one declared transform in the
existing plugin process. The action never submits. Keep routing identities in
the host, reuse local session selection and invalidate results on scope or
runtime changes. The renderer owns edit freshness and one-step undo.

## Consequences

No new page code, persistent draft format, history access or suggestion grant.
A plugin may see sensitive text the user explicitly transforms. Localized
permission review and visible attribution are therefore required. A stale
reply is discarded rather than merged with intervening user edits. Existing
plugins with no declarations see no new controls or calls.
