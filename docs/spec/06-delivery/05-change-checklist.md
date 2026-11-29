# 05. Change Checklist

> A practical checklist agents must run before finishing work.  
> Cross-references: [ai-development-workflow](03-ai-development-workflow.md) · [e2e-test-plan](04-e2e-test-plan.md) · [decisions-log](../08-meta/decisions-log.md) · [ADR index](../../adr/README.md) · [BOARD](../../project/BOARD.md)
>
> Workflow authority: [AGENTS.md](https://github.com/sssyq223/AsterDesk/blob/main/AGENTS.md). Follow its workflow
> when delivery guidance conflicts; report and correct documentation drift.

---

## 0. GitHub Issue Intake

When the prompt includes a GitHub issue URL or an unambiguous issue number for
this repository, complete this gate before the request-start checklist:

- [ ] Issue title, body, labels, comments, and state were fetched.
- [ ] The reported problem was independently verified (reproduced or evidenced
  for a bug; confirmed missing or incomplete and in scope for a feature).
- [ ] Implementation started only after the problem was confirmed to exist.
- [ ] If the problem does not exist: verification evidence was reported; any
  authorized issue comment records it and closure occurs only when conclusive.
- [ ] Inconclusive issues remain open with the verification limitation recorded.
- [ ] Authorized follow-up after a fix reports its actual resolution and delivery
  state; issue management was not inferred solely from a linked issue.
- [ ] Any comment uses the issue's language.
- [ ] No unrelated issue was commented on or closed.
- [ ] Git push was not inferred from the issue link.

See [R5 — Verify linked GitHub issues](03-ai-development-workflow.md#r5--verify-linked-github-issues-before-work-then-reply-and-close).

---

## 0.1 GitHub Pull Request Intake

When the prompt includes a GitHub pull request URL or an unambiguous pull
request number for this repository, complete this gate before rewriting the
change or starting follow-up:

- [ ] Pull request title, body, files, commits, comments, checks, draft
  state, base/head, and linked issues were fetched.
- [ ] The **principle** was independently judged (real in-scope problem;
  approach compatible with baseline, security, and architecture).
- [ ] Sound contributor work and authorship were preserved; minor style or
  completeness issues did not cause a replacement or restart request.
- [ ] Only minimal landing fixes were made, with commits only when requested.
- [ ] Build, typecheck, relevant tests, required E2E, security, data-safety,
  protocol-compatibility, conflict, required review, and draft gates remain
  satisfied before landing; sound direction does not waive them.
- [ ] Separate follow-up after landing uses a new R4 request branch and worktree
  from current `origin/main`.
- [ ] If the principle is not sound or a harm blocker exists: no merge occurred;
  evidence was reported and the idea was not silently reimplemented.
- [ ] A draft PR was not merged unless explicitly authorized or marked ready.
- [ ] Any authorized comment uses the pull request's language.
- [ ] No unrelated pull request was commented on or merged.
- [ ] The contributor's branch was not force-pushed. PR actions and remote
  publishing stayed within the authorized task scope.

See [R6 — Review linked pull requests and preserve landing gates](03-ai-development-workflow.md#r6--review-linked-pull-requests-and-preserve-landing-gates).

---

## 1. Request Start Checklist

Before editing any file for a new request:

- [ ] Existing uncommitted work is identified and preserved.
- [ ] Current `origin/main` is fetched without changing unrelated local work.
- [ ] One dedicated `<type>/<short-description>` request branch and worktree
  are created from that `origin/main` revision; resumed work stays in the
  existing request worktree.
- [ ] The request worktree reuses the primary checkout's toolchains, package
  stores, caches, and ignored local configuration where safe.
- [ ] Mutable, incompatible, or concurrency-sensitive environment state stays
  worktree-local and ignored.
- [ ] The current branch is not `main` before implementation begins.
- [ ] Delivery scope is recorded: commit only when the user asks; branch push,
  PR/MR, and landing follow the authorized route and any branch-only or draft-only
  limits. Commit/push requests do not create a local-main integration route.

---

## 2. Impact Analysis

Before starting implementation, answer these questions:

- [ ] What behavior changes does this change introduce?
- [ ] Which specs are affected? (list file paths)
- [ ] Does this change touch an architectural boundary? (process model, IPC, storage, security, plugin API)
- [ ] Does this change affect user-visible or protocol-visible behavior?
- [ ] Which observable behaviors and invariants must be covered, and what is
  the lowest test level that would fail on regression? Which targeted checks,
  representative user path, and relevant E2E suites are required?
- [ ] Which milestone deliverable does this relate to? (M1–M6, or none)

Reference the [spec update matrix](03-ai-development-workflow.md#3-spec-update-matrix) to determine required doc updates.

---

## 3. Spec Sync Checklist

After implementation (or alongside it):

- [ ] Every affected spec file is updated with the new behavior.
- [ ] If `AGENTS.md` changed: `CLAUDE.md` still mirrors the non-negotiables,
  both files share the same `Policy-Sync:` token, and `pnpm check:agent-policy`
  passes. The reverse applies when only `CLAUDE.md` changed.
- [ ] If architectural boundary changed: ADR is written or updated in `docs/adr/`.
- [ ] If an implementation default changed: `decisions-log.md` entry updated.
- [ ] If baseline frozen decisions are affected: baseline bump + explicit ADR (not MVP-normal).
- [ ] Cross-references between specs are still correct (no stale links).

---

## 4. E2E / Test Doc Checklist

- [ ] If user-visible or protocol-visible behavior changed: new or updated scenario in [04-e2e-test-plan.md](04-e2e-test-plan.md).
- [ ] If a scenario was added or updated, it follows the template (ID, title,
  preconditions, steps, expected, specs, acceptance, milestone, status).
- [ ] If a scenario was added or updated, the traceability matrix in §8 is current.
- [ ] Tests were added or updated under `AGENTS.md` §12 for changed behavior,
  regressions, contracts, security boundaries, and lifecycle risks; new or
  changed features cover the representative user path.
- [ ] Applicable targeted static/unit/integration checks passed and the task
  diff was reviewed. Docs-only work verified links, paths, commands, and facts;
  no unit tests are required for changes without executable behavior.
- [ ] The task incorporated latest applicable `origin/main` and resolved
  conflicts in its own worktree before required task-candidate E2E ran there.
  Local `main` was never used as the E2E preparation branch.
- [ ] Evidence records task candidate commit, base revision, selected suites,
  results, and environment. Required suites recorded as `NOT RUN` include
  reason, alternative validation, and remaining risk; their gates stay incomplete.
- [ ] Before landing, the actual PR merge ref, merge queue, or equivalent trusted
  integration candidate from current target `main` passed required validation.
  Reused results prove executable-tree equivalence and applicable suites and
  environment; the branch name `main` alone is not a gate.
- [ ] Changed base, conflict resolutions, landing fixes, and review commits
  were checked for equivalence; affected suites were rerun before landing when
  executable content differed. Failed required suites block landing.
- [ ] `verify:ui:*` ran only if explicitly requested in the current task;
  UI-shaped changes did not authorize it. Real providers, paid APIs, production
  services, and the user's running instance retained explicit-authorization gates.

---

## 5. Git Commit Checklist

- [ ] The user requested a commit; otherwise leave the reviewed work uncommitted
  in the request worktree and report that state.
- [ ] Files were staged by explicit path and `git status` rechecked to confirm scope.
- [ ] Change is one logical unit (or split into focused commits).
- [ ] No secrets, tokens, or local data in the diff.
- [ ] No `node_modules/`, build artifacts, or release packages in the diff.
- [ ] Commit message has an English conventional subject (`type(scope): description`),
  blank line, and 1–3 short explanatory body paragraphs, wrapped around 72 columns.
- [ ] Spec updates committed with code when tightly coupled, or adjacent `docs:` commit for pure docs.
- [ ] `git diff --stat` reviewed — nothing unexpected.

---

## 6. Pull/Merge Request Checklist

Apply R4 within the authorized delivery scope; branch-only or draft-only
requests retain their narrower scope:

- [ ] Required task-candidate E2E ran in the task worktree after incorporating
  latest applicable `origin/main`, with candidate/base/environment recorded.
  An unavailable required suite is `NOT RUN`, leaving the gate incomplete.
- [ ] For authorized remote delivery: the request branch was pushed and its
  PR/MR opened/updated against `main` with only this task's changes; its
  description records impacted specs, scenarios, and actual validation.
- [ ] Before authorized landing: the actual PR integration candidate was
  validated against current target `main`. Result reuse requires executable-tree
  equivalence and applicable suites/environment, not a branch-name match.
- [ ] Build, typecheck, relevant tests, required E2E, security, data-safety,
  protocol, conflict, required review, and draft gates passed before remote merge.
  A failed required suite blocks landing; `NOT RUN` is not a pass.
- [ ] Remote `main` was merged only through repository gates using a permitted
  strategy. Local `main` was safely synchronized after landing and the landed
  change verified before cleanup.
- [ ] No direct main push, force-push, local-main E2E preparation merge,
  discarded unrelated work, or bypassed gate was inferred from the request.
  Blockers and outstanding integration work were reported.
- [ ] Only the clean own merged worktree and local branch were removed after
  synchronization and verification (`git worktree remove`, `git branch -d`).
- [ ] Issue reference is included when applicable (e.g. `Refs #12` or
  `Closes #12`).

---

## 6.1 Merge Cleanup Checklist

Run after the PR/MR lands in remote `main` and local `main` is safely
synchronized; do not substitute a local task merge:

- [ ] Remote landing is verified using the permitted merge strategy, then local
  `main` is safely synchronized and includes the landed change. Dirty state,
  divergence, or unrelated work is preserved and any blocker reported.
- [ ] The request worktree is clean — no uncommitted or untracked request files
  remain.
- [ ] `git worktree remove <worktree-path>` succeeded without forcing.
- [ ] `git branch -d <type>/<short-description>` succeeded (no `-D` fallback on
  an unmerged branch).
- [ ] `git worktree prune` leaves `git worktree list` free of stale entries for
  this request.
- [ ] No other agent's worktree or branch was removed.
- [ ] If launch was requested after delivery, the app was built and started
  from the integrated `main` checkout and its development environment.

---

## 7. App version release checklist (stable tag)

Required for every stable app version bump / tag (D164). Skip only for
documentation-only work or non-release chores.

- [ ] `packages/shared/src/changelog.ts` has a newest-first entry for the
      release version under `en` and every shipped product locale (no leading
      `v`).
- [ ] Highlight counts match across locales; English is the source of truth.
- [ ] Bullets are short user-facing product notes (not raw PR/commit lists).
- [ ] Pre-release-only versions are omitted from the product catalog unless
      product explicitly ships in-app notes for that channel.
- [ ] `packages/shared/src/changelog.test.ts` lists the new version first.
- [ ] `pnpm --filter @asterdesk/shared test` passes catalog alignment.
- [ ] `README.md` and `README.zh-CN.md` state the current
      `<major>.<minor>.x` release line and contain no toolchain, command,
      Highlights, or roadmap claim the release invalidates.
- [ ] `node scripts/check-release-docs.mjs` passes (version surfaces,
      shipped-locale catalog, README release line).
- [ ] Documentation commit is on the release branch **before**
      `node scripts/release.mjs <version> --tag` / `git tag v<version>`.
- [ ] GitHub auto-generated release body is treated as web-only, not the
      in-app source ([06-release-runbook.md §4.1](06-release-runbook.md#41-mandatory-release-version-surface-gate-d164--d260)).

---

## 8. Final Definition-of-Done Gate

Before marking work complete, verify **all applicable** conditions under the
user's delivery scope:

| # | Gate | Source |
|---|---|---|
| 1 | One request branch/worktree created from current `origin/main`; environment reused where safe | [R4 — Request branch + worktree + merge gate](03-ai-development-workflow.md#r4--request-branch--worktree--merge-gate) |
| 2 | Code/doc implements the planned change | Step 4 of [development loop](03-ai-development-workflow.md#2-development-loop) |
| 3 | All impacted specs updated | [R1 — Spec-sync](03-ai-development-workflow.md#r1--spec-first--spec-sync) |
| 4 | E2E scenarios documented (or confirmed not needed) | [R3 — E2E coverage doc](03-ai-development-workflow.md#r3--e2e-coverage-doc) |
| 5 | Applicable targeted checks passed; code-bearing task-candidate E2E ran in its worktree with candidate/base/environment recorded; actual PR integration candidate validated before landing; result reuse proves executable-tree equivalence; failed required suites block landing and `NOT RUN` leaves gates incomplete; `verify:ui:*` requires an explicit current-task request | [R7 — Validate task and PR integration candidates](03-ai-development-workflow.md#r7--validate-task-and-pr-integration-candidates) |
| 6 | Commit made only when requested, with conventional subject and body and explicit staged paths | [R2 — Commit only when requested](03-ai-development-workflow.md#r2--commit-only-when-requested) |
| 7 | BOARD updated if milestone deliverable completed | Step 5 of development loop |
| 8 | No secrets or local data in diff or commit | [§4.4 Never commit](03-ai-development-workflow.md#44-never-commit) |
| 9 | Authorized remote landing passed repository gates; local `main` synchronized afterward and landing verified before removing the clean own merged worktree/branch; narrower handoffs report outstanding integration work | [R4 — Request branch + worktree + merge gate](03-ai-development-workflow.md#r4--request-branch--worktree--merge-gate) |
| 10 | After verified landing and synchronization, the own merged worktree/branch is removed; cleanup blockers reported | [§6.1 Merge Cleanup Checklist](#61-merge-cleanup-checklist) |
| 11 | If an issue was linked: verified before work; authorized follow-up uses its language and closes only when conclusive | [R5 — Verify linked GitHub issues](03-ai-development-workflow.md#r5--verify-linked-github-issues-before-work-then-reply-and-close) |
| 12 | If a PR was linked: direction reviewed; contributor work/authorship preserved; required landing and draft gates satisfied | [R6 — Review linked pull requests and preserve landing gates](03-ai-development-workflow.md#r6--review-linked-pull-requests-and-preserve-landing-gates) |

If any applicable gate fails, the requested integration is **not Done**; report
the blocker without weakening the gate.
