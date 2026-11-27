# ADR: Task delegation and independent-session routing

- Status: Accepted
- Date: 2026-11-27

## Context

The Task lifecycle and session collaboration descriptions both advertised
ordinary delegation and parallel work. Models could replace bounded subagents
with independent sessions, changing ownership and permission boundaries.

## Decision

Use Task by default for ordinary delegation, parallel investigation, review,
and follow-up exchanges with a subagent. Resume an existing subagent through
Task rather than creating an independent session merely to continue talking.

Creating an independent session through SessionTask requires the user's
explicit request for a separate session or conversation. Contacting an
intended existing independent session and managing already-authorized session
work remain valid uses. Generic references to workers, helpers, subagents,
parallel work, or follow-up are not authorization to create sessions.

If Task is unavailable, report the limitation instead of silently substituting
SessionTask. This also applies to the personal assistant coordinator. Its
existing tool restrictions remain unchanged.

Keep the shared runtime routing prompt, Task description, plugin description,
and examples consistent. Routing guidance does not change host admission,
permissions, lifecycle semantics, or establish a new security boundary.

## Consequences

Users need not name tools for ordinary delegation. Independent-session
creation becomes explicit. Prompt regression tests check the composed Agent,
Plan, and coordinator guidance plus the bundled plugin description. Synthetic
tests do not prove that every live model will choose the intended tool.
