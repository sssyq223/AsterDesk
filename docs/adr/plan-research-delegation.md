# ADR plan-research-delegation: Read-only research delegates in Plan mode

- Status: Accepted
- Date: 2026-11-26
- Amends: [ADR 0062](0062-bounded-subagents-behind-a-task-tool.md), [ADR 0246](0246-subagent-opt-in-parent-tool-inherit.md)

## Context

Plan previously hid Task to prevent a delegate from bypassing the proposal
contract with shell or editing tools. Research and independent review do not
require implementation authority, so disabling every delegate also prevented
useful parallel investigation before approval.

## Decision

Expose Task and its wait/list/stop lifecycle in Plan, subject to the existing
global delegation setting. Goal and assistant-coordinator behavior is unchanged.
Resolve a fresh per-run definition with only built-in Read, ReadContext (fast
mode), Glob, and Grep; intersect explicit declarations and cap inherited catalogs.
Reject definitions with no remaining tool. Do not mutate saved definitions.

Keep role-specific guidance separate: the parent system prompt and Task
description explicitly allow the research Task lifecycle. Only the child prompt
receives the ban on further delegation; it must not label the parent as a
research delegate or tell the parent not to delegate.

Plan delegates have no shell, process, writing, plugin/MCP, approval, mode-switch,
or recursive-delegation tools. Task instructions cannot grant them. The same cap
is reapplied to resumed delegates. A Plan-started run remains capped if its parent
returns to Agent; previously started mutating delegates cannot call non-research
tools while the parent is in a contract mode. Existing in-flight operations are
not retroactively cancelled by a mode change.

Force inherited session permissions for Plan delegates. Host-core ignores all
delegate permission overrides in Plan and Goal as a second boundary. External
reads retain ordinary session path validation and approval behavior. The parent
Plan tool policy and proposal approval/execution transition are unchanged.

## Consequences

A user can request parallel research without leaving Plan or authorizing
implementation. An agent's name is not a permission grant: even a fixer persona
receives only the permitted research tools. Research-only delegates cannot run
tests or development servers; the parent can discuss required validation in the
proposal. This favors a small enforceable boundary over prompt-only restrictions.

Regression coverage exercises real child loops with synthetic model responses,
blocked tool calls, definition projection, permission caps, mode transitions,
resume handling, and unchanged Agent/Goal behavior without paid model requests.
