# ADR: Unified agent execution workflow

- Status: Accepted
- Date: 2026-12-31

## Context

The Safe/Fast split duplicates prompt and tool selection across root sessions
and delegates. PatchEdit converts structured changes to Host Edit and repeats
original text for replacements/deletions. ReadContext converts a padded line
range to Read. These wrappers increase model instructions and maintenance.
Users should not choose implementation strategies before beginning a task.

## Decision

Use one default workflow with Read, Glob, Grep, Write and line-anchored Edit.
Retain root read-only exec and derived exec for ordinary read-capable Agent
delegates. Each child can call only its resolved native read grants. Plan/Goal
negotiation, coordinators and private expert roles keep existing exclusions.

Remove behavior selectors and metadata badges. Stop forwarding behaviorMode
from launchers, and ignore it in runtime options and root reuse matching.
Keep legacy settings/frontmatter types, parsing and Host persistence so existing
profiles remain readable and unrelated saves do not discard user data.
No database migration or protocol version change is needed. Historical
PatchEdit/ReadContext tool records remain inspectable through existing history
rendering. OpenAI /fast retains independent service-tier semantics.

Compose one concise execution strategy for roots and delegates. Keep exec
instructions in one shared block, tool-specific rules with the actual tools,
and delegation routing once in ordinary parent prompts. Parents report milestones
and long silence without tool-call counts. Keep persona, project instructions,
memory, progress/resume and mode policy composition.

## Consequences

There is one supported editing surface and fewer model-facing rules.
The default Edit workflow retains Host tag/provenance, path, permission,
locking, timeout and mutation failure guards. Mandatory expectedText from the
retired wrapper is no longer model-facing. Optional expectedRanges remain
validated by Host Edit for old clients. This is a deliberate tradeoff matching
the existing Edit contract; no guard in Host Edit is weakened.

Existing saved Safe/Fast selections no longer select different behavior.
No automatic provider benchmark or speed guarantee is claimed. Regression
coverage exercises both legacy values, real provider/Host fixture boundaries,
delegate grants, mode changes, prompt recomposition and the bundled sidecar.
