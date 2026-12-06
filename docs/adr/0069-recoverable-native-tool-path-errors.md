# ADR 0069: Make native-tool path mistakes recoverable

- Status: Accepted for implementation
- Date: 2026-08-10
- Deciders: AsterDesk core
- Amends: D185, D192
- Amended by: [ADR 0087](0087-line-anchored-edit-contract.md) (§2's byte-faithful
  `Read` content is replaced by line-numbered, tagged output);
  [ADR 0048](0048-lazy-per-turn-tool-activation.md) (2026-12-06 amendment makes
  Agent `Glob`/`Grep` core, superseding decision 1's discovery prerequisite)
- Related: [02-agent-runtime](../spec/03-runtime/02-agent-runtime.md) ·
  [03-tools-and-permissions](../spec/03-runtime/03-tools-and-permissions.md) ·
  [08-component-spec §9](../spec/04-ux/08-component-spec.md) · E2E-019e ·
  E2E-083 · E2E-095

## Context

Recent durable sessions showed a repeated path-shape mismatch between the
model and the native tools. `Read` was called with a directory after a guessed
file name did not exist, and `Grep.path` was repeatedly given one explicit file
even though the host accepted only directories. These were recoverable
inspection mistakes, but they were reported as generic execution failures.

The transcript compounded the problem. A failed tool row correctly retained
its own error, while the containing activity group also derived a terminal
failure from any child error. A later successful search and final answer could
therefore leave a completed turn labeled `Failed after ...`.

## Decision

1. Use `Glob` when a directory must be listed or a file name is uncertain.
   Originally this required `ToolSearch` on a new Agent prompt; the 2026-12-06
   D185 / ADR 0048 amendment makes `Glob`/`Grep` directly available in both
   Safe and Fast profiles. The following path and error contracts still apply.
2. Enforce and advertise one portable path contract:
   - `Read.path` accepts an existing regular text file, never a directory.
   - `Glob.path` accepts a directory.
   - `Grep.path` accepts either one file or a directory tree. An explicit file
     is searched directly, and `include` still filters its basename.
3. A directory passed to `Read` returns public `INVALID_ARGUMENT`, not
   `TOOL_FAILED`. Its result includes `suggestedTool: "Glob"` and bounded
   `suggestedArgs` with the original path and `pattern: "**/*"` so the model can
   correct the call without guessing.
4. Host definitions, runtime TypeBox schemas, main-Agent guidance, and
   subagent guidance carry the same path semantics. Subagents do not receive
   `ToolSearch`, so their guidance refers only to tools actually available to
   the definition.
5. A tool error remains visible and auto-expanded on its own ToolCallRow. The
   activity group represents processing duration and step containment only; it
   never infers terminal turn failure from child rows. Terminal agent errors,
   the TurnOutcomeCard, sidebar state, and notifications remain the single
   turn-outcome surfaces.

No host protocol or storage-schema version changes. The existing tool result
is already a structured JSON value, and the Grep input shape remains a string.

## Consequences

- Common single-file Grep calls stop failing on a directory-only contract.
- A mistaken directory Read receives an actionable, non-retriable correction
  rather than an ambiguous execution failure.
- Recovered turns no longer look terminally failed, while the original failed
  call remains auditable in the expanded transcript.
- The original search-deferral trade-off was superseded by D185's 2026-12-06
  amendment: common file searches are core; ancillary tools remain deferred.

## Alternatives considered

### Put Glob and Grep back in the Agent core

Originally rejected because the path mistake could be corrected without paying
both schemas on every prompt. Accepted in the 2026-12-06 D185 amendment for
direct access to frequent searches across models, independently of path-error
recovery.

### Silently execute Glob when Read receives a directory

Rejected. It would make the audited tool name disagree with the executed
operation and return a result shape outside Read's contract.

### Keep Grep directory-only

Rejected. A direct file path is unambiguous, cheaper than walking its parent,
and common across coding-agent tool conventions.

### Mark the activity group failed after the turn settles

Rejected. Settlement does not mean every intermediate tool call succeeded;
the dedicated terminal outcome surfaces already own turn failure.
