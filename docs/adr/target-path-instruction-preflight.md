# ADR: Target-path instruction preflight

- Status: Accepted
- Date: 2026-11-29
- Supersedes the session-root-only discovery, directory claim cache and
  mutation fallback decisions in [ADR 0044](0044-session-bound-project-instruction-preflight.md)
- Extends [ADR 0037](0037-project-instruction-chain.md)
- Related: [Agent runtime §7.3](../spec/03-runtime/02-agent-runtime.md#73-project-instruction-chain)

## Context

A non-project session starts in scratch but can receive permission to work in
an external repository. A project session can likewise edit another worktree.
Restricting discovery to the launch root omitted the target repository's
instructions. Filesystem permission alone did not present its development or
delivery constraints to the model. Updating a system prompt immediately before
executing a write was also insufficient: that write had already been planned
without the new rules.

The host remains the authority for session identity, filesystem grants and
root selection. Loading instructions must not turn model-supplied roots into
trusted scope or turn a preflight result into an execution grant.

## Decision

1. Record a host-owned session binding even when its project root is empty.
   Clearing a binding is distinct from registering a projectless session.
   Ignore worker-supplied roots and reject stale bindings across awaits.
2. Canonicalize targets using their nearest existing ancestor, so new files
   and linked paths use the same effective destination as execution. Retain
   the bound root for targets within the session project. For external
   targets, require host Read permission before ancestor discovery. Choose
   the nearest `.git` directory or regular worktree marker; never follow a
   marker symlink or read instructions outside the confirmed root.
3. Preserve the existing instruction filename priority, global-before-project
   ordering and combined UTF-8 budget. Non-repository scratch targets receive
   only global instructions. Session-group context continues to use the
   original session binding rather than the discovered target repository.
4. Cache read resolution only for an exact target within one prompt. Resolve
   mutations again on every attempt, including after compaction or a rule
   edit. Resolver failure keeps read fallback but blocks mutation execution.
5. Before a mutation executes, require the complete resolved chain to be
   present in that actor's actual model request. Otherwise return
   `INSTRUCTIONS_REVIEW_REQUIRED` with the chain and execute nothing. A later
   model request can retry the original call through unchanged host permission
   checks. Delegates track their own context; parent visibility is insufficient.
6. Recognize a deliberately narrow set of leading literal absolute shell
   targets (`cd`, `Set-Location`, `git -C`) for Bash and Process starts. Do not
   claim to parse arbitrary programs. For variables, scripts, later directory
   changes and additional targets, instruct the agent to Read an authorized
   absolute target in each directory and review its rules first.

## Consequences

- Projectless sessions and cross-worktree edits gain the target's instruction
  chain without silently changing their project association or permissions.
- A first mutation can require another model turn. An unavailable preflight
  now blocks mutations with `INSTRUCTION_PREFLIGHT_UNAVAILABLE`; it no longer
  degrades silently to launch-root rules.
- Exact-target read caching and per-mutation revalidation add resolver calls
  compared with the former directory cache. This avoids applying a sibling
  file's canonical-path claim or stale rules to a write.
- Shell discovery remains incomplete by design. Model guidance and explicit
  authorized reads remain necessary for dynamic programs; this is not a
  filesystem sandbox or a mechanical merge/push policy gate.
- Existing session data and tool arguments do not migrate. Runtime and host
  interfaces must be deployed together; preflight failure remains visible
  rather than allowing an unreviewed mutation.

## Alternatives considered

- **Only load the launch project:** retains the reported non-project and
  cross-worktree gap.
- **Trust the worker's desired repository root:** removes the host ownership
  boundary and permits arbitrary scans.
- **Inject a discovered chain and execute immediately:** cannot make an
  already planned write comply with rules the model has not received.
- **Parse every shell command:** cannot reliably infer dynamic paths, scripts
  or all side effects. The narrow recognizer documents its coverage instead.
- **Treat instruction review as permission:** would silently elevate filesystem
  or process access and bypass the existing execution authorization chain.

## Validation

`instruction-path-flow.test.ts` exercises real worker stdio, external target
selection, worktree markers, global ordering, denied/forged requests and
instruction junction containment. `instruction-guard.test.ts` exercises the
actual agent loop with a controlled model stream, first-write deferral,
unchanged retry arguments, multiple chains, compaction, resolver failures and
recognized shell starts. Existing loader, runtime, delegate and pool suites
remain regression gates. These tests do not claim a live provider/UI journey.
