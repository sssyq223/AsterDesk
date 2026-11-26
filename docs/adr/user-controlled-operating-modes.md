# ADR user-controlled-operating-modes: User-controlled operating modes

- Status: Accepted
- Date: 2026-11-26
- Amends: [ADR 0062](0062-native-read-only-plan-mode.md), [ADR 0198](0198-goal-contract-mode.md)

## Context

A model could call `EnterPlanMode` or `EnterGoalMode` during an Agent turn.
That changed the persisted operating mode and removed execution and delegation
tools even when the user expected the conversation to remain in Agent mode.
A request to discuss a plan therefore changed the session's available tools
without an explicit selection by the user.

## Decision

Only explicit user mode selection enters Plan or Goal. Remove model-facing
`EnterPlanMode` and `EnterGoalMode` implementations and exclude these reserved
names from every mode's tool catalog, including tools supplied by extensions.
Reject stale calls before extension dispatch. The system prompt explains that
an Agent-mode request for a plan can be answered without changing modes.

Keep the user mode selector and the same live Agent instance. Plan and Goal
retain their existing proposal submission, approval, and execution behavior.
Approving a proposal still authorizes its execution transition. Rejecting a
proposal retains the selected contract mode; it is not a way to restore Agent
tools. This decision does not expand delegation in contract modes.

## Consequences

Users control the tools and workflow associated with their selected mode.
Historical model calls cannot silently re-enter a contract mode. Regression
coverage checks all three modes, reserved-name filtering, tool discovery,
stale-call rejection, user mode changes, and proposal submission.
