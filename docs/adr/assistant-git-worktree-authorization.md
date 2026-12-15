# ADR: Assistant Git worktree discovery and authorization

- Status: Accepted for implementation; packaged user acceptance pending.

## Context

The Git UI already discovers worktrees. AssistantStatus and task proposal validation previously used only the registered-project list, and Host desktop grants rejected an otherwise valid linked worktree. Requiring duplicate project registration is not a substitute for connecting these existing capabilities.

## Decision

- Extract the existing metadata-only Git worktree query in the desktop Git service. Both the Git UI and assistant use the same command runner and parser, without loading diffs or commit history for assistant discovery.
- AssistantStatus accepts optional `projectPath` for on-demand discovery, returning `workspaceLookup` with worktree paths, branches and flags, bounded to 10 rows with pagination under the long-term context decision. Ordinary status requests do not scan repositories.
- Proposal `projectPath` remains the exact execution workspace, not a repository label. A registered project or an existing worktree discovered from a registered project is eligible. Revalidate on confirmation and activation; never replace a missing worktree with its main checkout.
- Host remains authoritative. Desktop grants may name a linked worktree only after verifying its Git common directory and reciprocal worktree administrative pointers against a registered project. Copied `.git` markers, nested directories, missing paths and unrelated repositories do not establish membership. Reads are bounded; no shell or model call is introduced in Host.
- Grant permissions, expiration, budget, source identity and exact target-path checks are unchanged. Discovering siblings does not authorize all of them. Plugin-originated grants cannot use this desktop override.
- Standard main-checkout and linked-worktree layouts are supported. Unrecognized/separate-git-dir layouts fail closed for inferred association; explicit registered-project behavior is unchanged.

## Compatibility and limits

No database migration, project auto-registration, existing task rewrite or automatic restart is performed. Worker creation retains the existing session/project bookkeeping. Existing session-selection confirmation remains unchanged. Metadata verification is not protection against a local actor who can rewrite the repository's Git administration files. Model directory choice and full delegation/proactive-report acceptance still require a packaged live trial.
