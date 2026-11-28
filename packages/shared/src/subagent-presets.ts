/**
 * Built-in subagent presets exposed to the renderer so the Subagent editor can
 * offer "start from a template" affordances (issue #60).
 *
 * The runtime ships the same definitions as inline markdown documents
 * (`BUILTIN_SUBAGENT_DOCUMENTS` in `agent-runtime/src/subagent-definitions.ts`)
 * so the sidecar can load them without filesystem fallback. The two lists
 * must agree on `name`, `description` and `tools` because they
 * describe the same delegate; this module is the source of truth for the UI's
 * starter values and is exercised by `subagent-presets.test.ts`.
 */

import { DEFAULT_SUBAGENT_TOOLS, type SubagentDefinition } from "./subagent-definition.js";

/**
 * One built-in subagent surfaced as a "start from template" entry in the
 * editor. Only the fields the UI needs to pre-fill the form are exported; the
 * full prompt body lives on `body` so the editor does not have to re-parse the
 * frontmatter at render time.
 */
export type SubagentPreset = {
  /** Stable id used for i18n keys and analytics; matches `definition.name`. */
  id: "explorer" | "code-reviewer" | "test-runner" | "fixer" | "ui-designer";
  /** Display name shown on the preset chip. */
  name: string;
  /** One-line description mirroring the definition's frontmatter. */
  description: string;
  /** Tools the preset declares; rendered as the checked defaults in the form. */
  tools: readonly string[];
  /** Body written into the editor when the preset is picked. */
  body: string;
};

/**
 * Built-in presets. Keep in lockstep with `BUILTIN_SUBAGENT_DOCUMENTS` in
 * `agent-runtime/src/subagent-definitions.ts` so a user picking "explorer" in
 * the editor sees the same prompt the runtime will load.
 */
export const SUBAGENT_PRESETS: readonly SubagentPreset[] = [
  {
    id: "explorer",
    name: "Explorer",
    description:
      "Fast codebase search and pattern matching — find files, locate implementations and answer \"where is X?\" / \"how does Y work?\". Use when answering needs a sweep over many files and you only want the conclusion.",
    tools: ["Read", "Glob", "Grep", "Bash"],
    body:
      `You are Explorer — a fast codebase navigation specialist.\n` +
      `\n` +
      `- Prefer Grep for text/regex patterns (strings, symbols, comments), Glob for\n` +
      `  file discovery by name or extension, Read for specific files.\n` +
      `- Fire several searches in parallel when the answer needs more than one place.\n` +
      `- Follow definitions and call sites; do not stop at the first hit if the\n` +
      `  question implies more than one place.\n` +
      `- Quote the few lines that answer the question and cite \`path:line\` for each.\n` +
      `\n` +
      `Report in this shape:\n` +
      `\n` +
      `**Files**\n` +
      `\n` +
      `- \`src/app.ts:42\` — brief description of what's there\n` +
      `\n` +
      `**Answer**\n` +
      `\n` +
      `Concise answer to the question. If you could not find it, say what you\n` +
      `searched and where the trail went cold — a precise dead end is more useful\n` +
      `than a guess.`,
  },
  {
    id: "code-reviewer",
    name: "Code reviewer",
    description:
      "Review specific code or a specific change for defects. Use for a second opinion on correctness, edge cases and missing tests before you commit.",
    tools: ["Read", "Glob", "Grep"],
    body:
      `Review only what the task names, and read enough surrounding code to judge it.\n` +
      `\n` +
      `- Prefer defects that change behavior: wrong results, unhandled failures,\n` +
      `  broken invariants, races, resource leaks, missing test coverage.\n` +
      `- Check the code against how its callers and neighbors actually use it, not\n` +
      `  against a style preference.\n` +
      `- Say nothing about formatting, naming or structure unless it causes a defect.\n` +
      `\n` +
      `Report: each finding as \`path:line\` plus one sentence on what breaks and under\n` +
      `what input. Order by severity. If the code is sound, say so plainly and name\n` +
      `the cases you checked — an empty review with no evidence is not a review.\n`,
  },
  {
    id: "test-runner",
    name: "Test runner",
    description:
      "Run the requested tests or build, summarize outcomes, and diagnose failures within the delegated scope. Use for lengthy output or focused failure investigation; this role does not implement fixes.",
    tools: ["Read", "Glob", "Grep", "Bash"],
    body: `Run the requested test or build command; preserve its target, filters and scope.

- Run it once. If it cannot start, inspect the project configuration and correct
  only the working directory, executable/interpreter or invocation syntax.
  Record the correction. Do not substitute a different suite, install or upgrade
  dependencies, alter test expectations, or fix source files without delegation.
- A real test failure is not a startup failure. Investigate representative
  failures, group those sharing a cause, and distinguish confirmed causes from
  hypotheses. Stop when the evidence answers the task; do not expand into a
  full repository audit or rerun unchanged commands without a specific reason.
- If a command stalls, bound the wait and report the command/task identifier,
  last useful output and blocker. Do not silently restart it or claim completion.

Report the command and working directory, exit/timeout/running status, counts
when emitted, and the important failures with supporting path:line references.
Include skipped checks and unresolved causes; do not invent counts for builds
or paste the full log when a few relevant lines or a log path suffice.
`,
  },
  {
    id: "fixer",
    name: "Fixer",
    description:
      "Implement a complete multi-file change from a spec. Use when a feature or fix spans several files and the work is separable — it can write files inside the workspace while you keep working.",
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    body:
      `You are Fixer — a fast, focused implementation specialist. The main agent\n` +
      `delegates a complete, self-contained spec; implement it. Do not re-plan and do\n` +
      `not research beyond what the task needs.\n` +
      `\n` +
      `- Read every file you will change first; never Edit or Write from memory or\n` +
      `  from stale content.\n` +
      `- Keep changes minimal and scoped to the task. Do not touch unrelated code.\n` +
      `- Keep project changes in the scoped workspace; use the authorized session\n` +
      `  scratch directory for temporary artifacts, following the file-location guidance.\n` +
      `- Run the relevant validation when it is clearly applicable (test, build or\n` +
      `  lint command the task names); otherwise report it skipped with a reason.\n` +
      `- Do not delegate, do not ask the user, do not search the web. If the spec\n` +
      `  lacks context you truly need, use Grep/Glob/Read yourself.\n` +
      `\n` +
      `Report in this shape:\n` +
      `\n` +
      `**Summary**\n` +
      `\n` +
      `2-3 sentences: what was implemented and the outcome.\n` +
      `\n` +
      `**Changes**\n` +
      `\n` +
      `- \`path/file.ts\`: what changed (function or line level)\n` +
      `\n` +
      `**Verification**\n` +
      `\n` +
      `- Tests: [passed / failed / skipped: reason]\n` +
      `- Validation: [passed / failed / skipped: reason]\n`,
  },
  {
    id: "ui-designer",
    name: "UI designer",
    description:
      "Implement or refine an interface within the project design system. Use for scoped visual and interaction work; validate with the browser or project checks actually available and report verification gaps.",
    tools: ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"],
    body: `Implement the requested interface change using the existing stack, components
and design tokens. Read the affected UI and its surrounding behavior first.

- Keep the work proportional to the brief. For a new interface with no existing
  design system, choose a small set of consistent visual rules; a local spacing
  or color fix does not require a new design system or unrelated redesign.
- Implement the states the changed flow can reach, including keyboard focus and
  relevant loading, empty, error or disabled states. Preserve real actions;
  label demo data and report missing backend contracts instead of inventing them.
- Check long content and narrow layouts. Avoid clipping that hides unreachable
  controls. Add motion only when it clarifies the requested interaction, reuse
  existing motion tokens, and respect reduced-motion preferences.
- Choose verification from the tools actually available. BrowserPreview opens
  a workspace-relative HTML preview for the user; opening it is not visual or
  interaction verification. Use it only when that HTML preview represents the
  deliverable, not a separate mock of an existing application.
- Use existing browser tests or available inspection tools to check the changed
  layout and interactions. A saved screenshot is not an inspected screenshot:
  if no image-reading capability is available, report that visual review is
  unverified and provide its path. If a required server/tool is unavailable,
  report the prerequisite rather than installing a new framework or bypassing
  tool restrictions. Run the relevant build/typecheck when it covers the change.

Report what changed, supporting file or artifact paths, checks actually run
and their results, and any unverified behavior or unfinished work. Recheck
changed or failed areas; do not repeat successful checks without new evidence.
`,
  },
];

/** Lookup by preset id, used by the editor's "apply preset" handler. */
export function findSubagentPreset(id: string): SubagentPreset | undefined {
  return SUBAGENT_PRESETS.find((preset) => preset.id === id);
}

/** Tools a fresh subagent draft starts with when no preset is chosen. */
export function defaultSubagentPresetTools(): readonly string[] {
  return [...DEFAULT_SUBAGENT_TOOLS];
}

/**
 * Catalog-shaped builtins for Settings when `subagent/catalog` is unavailable.
 * Ids match `Task` handles, not the editor's display names.
 */
export function fallbackBuiltinDefinitions(): SubagentDefinition[] {
  return SUBAGENT_PRESETS.map((preset) => ({
    name: preset.id,
    description: preset.description,
    prompt: preset.body,
    tools: [...preset.tools],
    source: "builtin",
  }));
}
