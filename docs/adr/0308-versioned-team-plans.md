# ADR 0308: Versioned team plans

Accepted on 2026-12-18. Extends ADR 0306.

## Context

Team roles and handoffs need a shared, inspectable plan. Repeating full task
instructions in independent messages makes revision and ownership ambiguous.

## Decision

Rust Host owns a versioned structured plan and generates a team.md text view.
Use existing KV storage, team membership, dispatch limits and file permissions.
Publish a complete replacement with an expected version and retry identity.
Persist dispatch IDs with the revision and index queued notices in a dedicated
KV namespace so the outbox can recover unclaimed queued notifications after
restart. Running deliveries still use the existing interruption policy.

## Alternatives

A project file as the authority could be changed outside Host validation and
would require safe concurrent writes. A new task executor would duplicate the
existing collaboration lifecycle. Neither is required for shared planning.

## Consequences

Members receive one version notification with explicit task IDs and dependencies.
Handoffs remain explicit messages. Task status is reported data. Artifact paths
identify project-relative locations without extending permissions. Project-free
plans carry no artifact paths. Old Hosts reject the new operations and should
upgrade with the bundled plugin.
