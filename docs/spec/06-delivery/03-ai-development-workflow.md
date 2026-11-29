# 03. AI-Assisted Development Workflow

> Scope: AI agents and human collaborators working on AsterDesk
> Status: Accepted
> Cross-references: [00-baseline](../00-baseline.md) · [decisions-log](../08-meta/decisions-log.md) · [acceptance-criteria](02-acceptance-criteria.md) · [e2e-test-plan](04-e2e-test-plan.md) · [change-checklist](05-change-checklist.md) · [ADR index](../../adr/README.md)

---

## 1. Core Workflow Rules

[AGENTS.md](https://github.com/sssyq223/AsterDesk/blob/main/AGENTS.md) is authoritative for AI-agent development workflow. R1–R7 summarize its spec-sync, commit, isolation, intake, and validation requirements; these labels are local to this document, not numbered root-policy rules. Treat conflicting delivery instructions as documentation drift and follow `AGENTS.md`. Domain specs remain authoritative for product behavior and acceptance criteria.

### R1 — Spec-first / Spec-sync

> **No behavior change without updating the corresponding spec.**

- Every code, config, or UX change that alters observable behavior must update the relevant `docs/spec/` document before or alongside the change.
- Architectural boundary changes (process model, IPC contract, storage ownership, security boundary) also require an ADR — see `docs/adr/README.md`.
- Pure refactor that preserves behavior and API contracts normally does not require product-spec updates. Commit authorization still follows R2.

### R2 — Commit only when requested

> **Commit only when the user asks.**

- When committing is authorized, keep each commit small, focused, and coherent.
- Stage files by explicit path and re-run `git status` to confirm the staged scope.
- Review the diff before committing and follow §4's message rules.
- Without commit authorization, report the verified work and leave it in the request worktree. Do not create a WIP commit or discard work merely to end a session.

### R3 — E2E coverage doc

> **Every feature/fix that affects user-visible or protocol-visible behavior must update e2e test documentation.**

- "User-visible": anything the end-user sees or interacts with (UI, CLI output, dialogs, notifications).
- "Protocol-visible": IPC messages, RPC methods, plugin API surfaces, event payloads.
- Document the scenario in `06-delivery/04-e2e-test-plan.md` — even before the automated test exists.
- Internal-only changes (logging format, internal variable rename) do not require e2e doc updates.

### R4 — Request branch + worktree + merge gate

> **One development request uses one dedicated branch and worktree created
> from current `origin/main`. Validate the task candidate there, then validate
> the PR integration candidate before landing through remote `main` gates.**

- Before editing a new request, identify and preserve existing work, fetch
  `origin/main`, and create the request branch and worktree from that revision.
  The primary checkout and local `main` are coordination surfaces, not
  development workspaces. Resume an existing request in its own worktree.
- Use one short-lived branch per request. Name it
  `<type>/<short-description>`, where `type` matches the conventional change
  type when practical, for example `feat/provider-import` or
  `docs/request-branch-workflow`.
- Use one dedicated worktree per request. Do not implement a new request in the
  primary checkout or reuse another request's worktree.
- Reuse the primary checkout's development environment where safe: installed
  toolchains, package-manager stores, build caches, and ignored local
  environment configuration remain the canonical environment. Reference or
  link those resources into the request worktree when required; do not copy
  environment state into tracked files. Install or generate worktree-local
  state only when isolation or version compatibility requires it.
- Development commits and direct pushes on `main` are forbidden.
- Commit only when the user asks (R2). A commit request does not itself
  authorize remote publishing. Honor the authorized delivery scope, including
  explicit branch-only or draft-only limits; do not turn it into a local
  `main` merge.
- Run targeted static, unit, and integration checks, review the task diff,
  and commit when authorized. Refresh the task against latest `origin/main`
  before candidate validation and resolve conflicts inside the task worktree.
  Rebase a private, unshared branch; for a shared branch use a non-destructive
  integration strategy or the PR integration candidate rather than force-push.
- Run required task-candidate E2E in the task worktree (R7), then use the
  authorized branch-push and PR/MR route. Validate the actual PR merge ref,
  merge queue candidate, or equivalent trusted integration candidate built
  from current target `main` before landing.
- Merge into remote `main` only through the required checks and reviews.
  Build, typecheck, relevant tests, required E2E, security, data-safety,
  protocol-compatibility, conflict, and draft gates remain in force (R6).
  Report actual blockers and incomplete gates; do not declare landing Done.
- Never merge the task into local `main` to prepare E2E or use local `main`
  as a temporary integration branch. The task incorporates latest applicable
  `origin/main`; the branch name is not a validation gate.
- After remote merge, safely synchronize local `main`, verify the landed
  change, then remove your own clean worktree and merged local branch.
  Preserve unrelated work and never remove another request's worktree.
- Single-owner exception: when you hold the sole write access to this
  repository and `main` has no PR-only or required-review protection, a
  change may land without a pull request. Run the task-candidate E2E on a
  task branch that already contains latest `origin/main`, fast-forward
  `main` from the clean coordination checkout, and push `main`. This
  replaces steps 11–13 of the development loop, so no PR integration
  candidate exists: the fast-forwarded commit must be exactly the commit
  that passed task-candidate E2E, and the CI result on `main` after the
  push is reported instead of PR checks. Every other landing gate in this
  rule still applies. Once a second write-access contributor, a protected
  `main`, or a review-required release gate appears, the PR route is
  mandatory again.
- If the user requests a launch after delivery, build and start the app from
  the integrated `main` checkout and its development environment.

### R5 — Verify linked GitHub issues before work, then reply and close

> **Verify a linked issue against current code before implementation. Close it only when the conclusion is clear and the task authorizes issue management.**

This rule applies when the user prompt includes a GitHub issue URL or an
unambiguous issue number for this repository.

- Fetch the issue (title, body, labels, comments, and state) before creating a
  worktree or changing files for the claimed problem.
- Independently verify the claim against the current codebase. For a bug,
  reproduce it or cite concrete code/spec evidence. For a feature or
  improvement, confirm the requested behavior is actually missing or incomplete
  and in scope.
- Do not start implementation until verification confirms the problem exists.
- If the problem does not exist (already fixed, invalid, or a
  misunderstanding), report the verification evidence. If authorized to manage
  the issue, comment and close only when conclusive; leave it open when
  verification is inconclusive and report what was checked.
- If the problem exists: follow R4 and implement the smallest coherent change.
  Any authorized issue follow-up must describe the actual resolution and
  delivery state; a local `main` merge is not a prerequisite.
- Write the GitHub comment in the language of the original issue title and
  body. Code, commits, specs, and other repository documentation stay English.
- Keep issue management and remote publishing within the task's authorization
  under R4 and `AGENTS.md`.
- Do not comment on or close unrelated issues. Do not reopen a closed issue
  unless the user explicitly asks.

### R6 — Review linked pull requests and preserve landing gates

> **Evaluate a linked pull request's principle and direction first. Preserve sound contributor work and authorship while satisfying every required landing gate.**

This rule applies when the user prompt includes a GitHub pull request URL or
an unambiguous pull request number for this repository.

- Fetch the pull request (title, body, files, commits, comments, checks, draft
  state, base/head, and linked issues) before creating a replacement
  implementation or requesting a rewrite.
- Independently judge whether the **principle** is sound. The change must
  address a real, in-scope problem, and the approach must be compatible with
  the baseline, security boundaries, and architecture (or be a justified
  spec-backed amendment).
- Do not reimplement the pull request as a replacement, close it for nits, or
  ask the contributor to start over when the principle is sound.
- Preserve the contributor's work and authorship. Make only minimal landing
  fixes; any commits still require user authorization under R2.
- Build failure, typecheck failure, relevant test failure, required E2E
  failure, merge conflicts, data corruption risk, security violations, secret
  leakage, privilege or sandbox bypass, and unresolved incompatible protocol
  changes block landing. A sound idea does not override a failing gate.
- Complete task-candidate and PR integration validation under R7 before an
  authorized merge into remote `main`. Defer only non-blocking polish;
  required coverage and acceptance criteria remain gates.
- After landing, follow R4 for a separate follow-up request from current
  `origin/main`. Any authorized PR comment uses the pull request's language
  and records the actual outcome and remaining work.
- If the principle is not sound, or a harm blocker exists (secrets, sandbox
  or privilege bypass, malicious or clearly destructive changes, out-of-scope
  reversal of a frozen decision, unrelated drive-by payload): do not merge.
  Report the evidence; do not silently reimplement the same idea as if the
  pull request never existed.
- Do not merge a draft pull request unless explicitly authorized or marked
  ready. Report the principle review and the remaining draft gate.
- Keep PR actions within the authorized task scope. Do not force-push the
  contributor's branch or infer permission to publish unrelated branches.
  Follow-up still follows R4's authorization boundary.
- Do not comment on or merge unrelated pull requests. An already-merged pull
  request is not reopened; remaining gaps become ordinary follow-up.
- When both an issue and a pull request are linked, R6 applies to the pull
  request and R5 still applies to the issue after the merged outcome.

### R7 — Validate task and PR integration candidates

> **Every code-bearing change requires relevant E2E against the task candidate
> in its dedicated worktree, then PR integration validation against the actual
> executable state about to land. Local `main` is never the preparation branch.**

This rule applies to changes that modify executable or runtime-affecting
content, including `apps/`, `packages/`, `crates/`, runtime scripts, build or
CI configuration, packaging behavior, protocol behavior, and persisted data.
Documentation-only changes are exempt when they do not alter executable
behavior.

Prepare the task candidate by incorporating latest applicable `origin/main`
and resolving conflicts in the request worktree. Run the selected suites
there, recording the tested candidate commit, base `main` revision, suites,
results, and environment. Select suites using `04-e2e-test-plan.md`; build,
typecheck, lint, unit tests, integration tests, manual review, and source
inspection do not replace relevant E2E.

Before remote merge, validate the actual PR merge ref, merge queue candidate,
or equivalent trusted integration candidate produced from current target
`main`. Reuse task-candidate results only when the executable tree against the
relevant target `main` is equivalent and the suites and environment apply.
The branch name `main` is not a gate. A changed base, conflict resolution,
landing fix, or review commit requires checking equivalence and rerunning the
affected suites when executable content differs, before landing.

Required validation follows `AGENTS.md`'s authorization boundaries.
`verify:ui:*` starts or attaches to Desktop and requires the user's explicit
request in the current task. UI-shaped changes do not authorize it. Real
providers, paid APIs, production services, and the user's running instance
also require explicit authorization.

If a required suite cannot run, record the suite, reason, alternative
validation, and remaining risk as `NOT RUN`. Authorized branch push and PR/MR
creation may proceed with that record to obtain capable-environment validation,
but the gate stays incomplete and landing is blocked until it passes. A
failed required suite blocks landing: classify and fix the failure and rerun
the required suite; do not weaken the gate or claim an unexecuted suite passed.

### GitHub issue templates

`.github/ISSUE_TEMPLATE` is the only public intake path (`blank_issues_enabled:
false`). English is the source label language; Chinese remains on the same
fields.

- **Bug report** requires: description, reproduction steps, expected behavior,
  actual behavior, app version, and OS. Logs, extra environment, and
  screenshots are optional. Settings → Info prefills version, OS, and
  environment when opened from the app (D313).
- **Feature request** requires: problem and proposed change. Alternatives and
  extra context are optional.

Do not weaken these required fields. Blank issues stay disabled.

---

## 2. Development Loop

Every change follows this sequence within the user's authorized delivery scope. Iterate when implementation reveals new requirements. Verify linked issues under R5 and review linked PRs under R6 before implementation or replacement; a sound PR must still satisfy landing gates.

```
0. If an issue or PR is linked: complete intake verification / principle review
1. Fetch origin/main + create one request branch and dedicated worktree
2. Read AGENTS, baseline + relevant specs
3. Plan change + list impacted specs, preserved behaviors, and required validation
4. Implement in the request worktree
5. Update specs / ADR / decisions-log and BOARD if needed
6. Update or add e2e scenarios when R3 applies
7. Run targeted static/unit/integration checks + review the task diff
8. Commit with conventional subject and body only when the user asks
9. Refresh the task against latest origin/main; resolve conflicts in its worktree
10. Run required task-candidate E2E in that worktree; record candidate/base/environment
11. When authorized: push the request branch + open/update its PR/MR to main
12. Validate the actual PR integration candidate and satisfy all landing gates
13. When authorized: merge into remote main through repository gates
14. Safely synchronize local main, verify landing, then clean the merged own worktree/branch
15. If launch was requested: build and start from landed main
```

### Step-by-step

| Step | Action | Output |
|---|---|---|
| **0. Intake** | Verify linked issue claims (R5) and judge linked PR direction (R6). Preserve sound contributor work and all landing gates. | Evidence and an in-scope implementation or landing decision. |
| **1. Branch + worktree** | Preserve existing work, fetch `origin/main`, and create a dedicated request branch and worktree from it. Reuse environment resources where safe. | Isolated task files based on current `origin/main`. |
| **2. Read** | Read root and applicable scoped `AGENTS.md`, `00-baseline.md`, and relevant specs. | Constraints and policy precedence understood. |
| **3. Plan** | List observable behaviors and preserved invariants, impacted docs, and the lowest test levels that would detect regression. | Impact and validation list. |
| **4. Implement** | Write code, config, or assets in the task worktree. | Scoped changed files. |
| **5. Spec-sync** | Update impacted specs, ADRs, and defaults; update `docs/project/BOARD.md` if a milestone deliverable completes. | Synchronized docs and board where applicable. |
| **6. E2E doc** | When R3 applies, update scenarios in `04-e2e-test-plan.md` and their acceptance-criteria links. | Updated scenarios or confirmed not applicable. |
| **7. Checks + review** | Run targeted static, unit, and integration checks required by the changed surface; review the task diff. | Recorded results and reviewed scope. |
| **8. Commit** | Commit only when requested, with explicit staged paths and a conventional subject plus body (§4). | Authorized commits or an uncommitted handoff. |
| **9. Refresh candidate** | Incorporate latest `origin/main` and resolve conflicts in the task worktree; do not force-push shared history. | Known task candidate and base. |
| **10. Task E2E** | Run relevant E2E in that task worktree under R7 and record candidate, base, suites, results, and environment. | Candidate evidence or an incomplete `NOT RUN` gate. |
| **11. Push + PR/MR** | When authorized, push the request branch and open/update its PR/MR targeting `main`. | Reviewable remote change and validation record. |
| **12. PR integration** | Validate the actual PR merge ref, queue candidate, or equivalent trusted synthetic candidate against current target `main`; check executable-tree equivalence before reusing results. | Required integration results, checks, and reviews. |
| **13. Remote merge** | When authorized and all gates pass, merge through the repository's permitted route; honor the draft gate. | Landed change or an explicit blocker. |
| **14. Sync + cleanup** | Safely synchronize local `main`, verify landing, and remove only the clean merged own worktree and local branch. | Synchronized coordination checkout and completed cleanup. |
| **15. Launch** | Only when requested, build and start from landed `main`. | Running app includes the delivered change. |

### Local Validation and E2E Execution Policy

- Select validation by behavior risk and regression scope under `AGENTS.md`
  §12. Documentation-only changes require links, paths, commands, and facts
  to be verified; no unit tests are required. A full unrelated suite is not
  the default, but a narrower passing test does not waive an applicable gate.
- Changes with material regression risk, including security boundaries,
  protocol contracts, data migrations, build configuration, or widely shared
  behavior, require targeted validation that can address that risk. New or
  changed features also cover the representative user path.
- E2E scenario documentation and execution are separate concerns. R3 requires
  scenario updates for user-visible or protocol-visible behavior.
- Code-bearing changes run the union of relevant E2E suites on the task
  candidate after incorporating latest applicable `origin/main`, inside the
  dedicated worktree. Use root `package.json` and `04-e2e-test-plan.md` for
  commands and suite selection. Never merge into local `main` for this gate.
- Before landing, validate the PR integration candidate against current target
  `main`. Reuse evidence only for an equivalent executable tree with applicable
  suites and environment; record both candidate and base revisions. A branch
  name alone proves nothing about equivalence.
- `verify:ui:*` requires an explicit user request in the current task; UI,
  icon, style, or main-renderer changes alone do not authorize it. Real
  providers, paid APIs, production services, and running user instances also
  retain the explicit-authorization boundary in `AGENTS.md`.
- Record unavailable required suites as `NOT RUN` with reason, alternative
  validation, and remaining risk. This leaves the gate incomplete even if an
  authorized push or PR/MR proceeds for capable-environment validation. Failed
  required suites block landing until fixed and rerun successfully.
- Required hosting-platform checks and reviews must pass before remote merge.
  If later changes alter the executable candidate, rerun affected suites before
  landing rather than deferring validation until after merge.

### Marketplace/update diagnosis gate

Plugin update incidents require an evidence-first prompt flow before code
changes:

1. Capture the exact plugin ID, installed version, displayed version, expected
   release, catalog URL, and observation time.
2. Fetch the live catalog and inspect the exact entry, then inspect the local
   catalog cache and installed registry independently.
3. Classify the failure boundary: publisher/catalog data, fetch/cache fallback,
   host version comparison, IPC propagation, or renderer presentation.
4. Run `pnpm check:marketplace -- --url <catalog-url> --plugin <id>`. Missing
   `shasum`, `url`, positive `sizeBytes`, or `permissions`, or a catalog
   `author` that is not a string (for example `{ name, url }` copied from a
   plugin manifest), is a release-data failure, not evidence of a stale
   renderer. Incomplete releases remain non-installable.
5. Reproduce with a fixture containing unsorted versions and incomplete
   metadata before changing host or renderer code.

The agent must state which boundary failed and what evidence rules out the
other boundaries. A client-side fallback may preserve safe discovery, but it
must not be used to conceal an invalid marketplace release.

---

## 3. Spec Update Matrix

Which change types require which doc updates.

| Change type | Spec update | ADR | Decisions-log | E2E doc | BOARD |
|---|---|---|---|---|---|
| New feature (user-visible) | Related domain spec | If architectural boundary | — | New scenario | If milestone deliverable |
| Bug fix (user-visible) | Related spec if behavior clarified | — | — | New or updated scenario | — |
| Bug fix (internal) | — | — | — | — | — |
| Refactor (behavior preserved) | — | — | — | — | — |
| Architectural change | Related specs + baseline | **New ADR** | Update entry if default changes | Update affected scenarios | — |
| New IPC/RPC method | `03-runtime/01-ipc-protocol.md` or `06-host-rpc-protocol.md` | If contract boundary | — | New protocol scenario | — |
| Plugin API addition | `07-plugins/03-plugin-api.md` | If boundary change | — | New plugin scenario | If M4 deliverable |
| Security change | `05-security/01-security.md` | If boundary change | Update if D001–D010 touched | New security scenario | — |
| UX change | Related `04-ux/` spec | — | — | New UI scenario | — |
| Spec-only update | The spec itself | — | — | — | — |
| Chore (deps, tooling) | — | — | If tooling decision | — | — |
| **App version release / stable tag** | `06-delivery/06-release-runbook.md` (mandatory version-surface gate before tag: shipped-locale `packages/shared/src/changelog.ts`, its test list, all workspace/Cargo/`APP_VERSION` versions, and the release line in `README.md` + `README.zh-CN.md`) | — | If release policy changes | Confirm E2E-067B still accurate | If milestone ship |

---

## 4. Git Commit Rules

### 4.1 Conventional Commits

Format: `type(scope): description`

| Type | Use for |
|---|---|
| `feat` | New feature |
| `fix` | Bug fix |
| `docs` | Documentation-only change |
| `test` | Adding or updating tests |
| `chore` | Build, deps, tooling, CI |
| `refactor` | Code restructuring, no behavior change |
| `perf` | Performance improvement |
| `build` | Build system or external dependency change |
| `ci` | CI/CD configuration change |

**Scope** is optional but encouraged — e.g. `feat(host-core):`, `fix(ui):`, `docs(spec):`.

### 4.2 Language

- Commit messages: **English only** (matches baseline language policy).
- Message requires a subject, blank line, and body. Use 1–3 short paragraphs explaining why, wrapped around 72 columns; single-line commits are rejected.

### 4.3 One logical change per commit

- Prefer small, focused commits.
- Spec updates that are tightly coupled to the code change should be in the same commit.
- Pure doc changes (spec rewrite, ADR) may be a separate adjacent `docs:` commit.

### 4.4 Never commit

- Secrets, API keys, tokens, passwords
- Local-only data (user configs, session data, logs)
- `node_modules/`, build artifacts, release packages
- Generated files that should be rebuilt per CI

### 4.5 Pre-commit checklist

Before committing, verify:

1. The user requested a commit; the change is one logical unit (or clearly split).
2. No secrets or local data in the diff.
3. Specs updated per §3 matrix.
4. E2E doc updated if behavior changed.
5. Task diff reviewed; files staged by explicit path and `git status` rechecked.
6. Commit message has a conventional subject, blank line, and explanatory body.

---

## 5. Branching Model

The repository uses a mandatory request-branch and worktree workflow:

- **`main`** is always deployable and is the protected integration target. Do
  not develop or create development commits on it, or push it directly.
- **Request branches and worktrees** are mandatory for every development request,
  including docs, chores, and small fixes. Create each branch and worktree from
  current `origin/main`. After remote landing and safe local synchronization,
  verify the landed change and remove the clean own worktree and merged branch.
- **Branch names** use `<type>/<short-description>` with a lowercase,
  kebab-case description. Allowed type prefixes mirror §4.1.
- **No long-lived development branch** exists. Each request gets a new branch;
  an old request branch must not be reused for unrelated work.
- **The primary checkout owns the default development environment.** Request
  worktrees reuse its toolchains, package-manager stores, caches, and ignored
  local configuration where safe. A request may create isolated local state
  when sharing would be unsafe or incompatible, but that state stays ignored
  and must not leak into commits.
- **Delivery follows R4's authorization boundary and fixed order.** Commit
  only when requested. Incorporate latest applicable `origin/main`, run required
  task-candidate E2E in the request worktree, then use the authorized push/PR
  route. Validate the actual PR integration candidate before remote merge;
  synchronize local `main` only after landing. Honor narrower delivery scopes.

Typical request start (run from the primary checkout; choose a path outside it):

```bash
git status --short
git fetch origin main
git worktree add -b <type>/<short-description> <worktree-path> origin/main
```

Create the task worktree directly from fetched `origin/main`; starting a
request does not require modifying local `main` or the primary checkout.
Never discard, stash, move, or overwrite unrelated work to start a request.

Environment reuse is resource-specific. Package-manager stores and language
toolchains are normally shared automatically. Ignored local configuration or a
compatible dependency tree may be referenced or linked from the primary
checkout when a task needs it. Build outputs that can race, mutable runtime
data, and incompatible dependency trees must remain worktree-local.

Typical authorized GitHub delivery (use the hosting platform's equivalent
when needed; each validation comment represents a required gate, not a waiver):

```bash
# in the request worktree, after targeted checks, diff review, and authorized commit
git fetch origin main
# private/unshared branch only; shared branches use R4's non-destructive route
git rebase origin/main
# run required task-candidate E2E here; record candidate/base/suites/result/environment
git push -u origin <type>/<short-description>
gh pr create --base main --head <type>/<short-description>
# validate the actual PR merge ref, merge queue, or equivalent integration candidate
# required integration E2E, checks, reviews, conflict and draft gates must pass
gh pr checks --watch
gh pr merge --merge

# only after remote landing, in the clean coordination checkout on local main
cd <primary-checkout>
git fetch origin main
git switch main
git pull --ff-only origin main
git merge-base --is-ancestor <type>/<short-description> origin/main
git worktree remove <worktree-path>
git branch -d <type>/<short-description>
git worktree prune
```

Do not force-push to refresh a shared branch. Do not merge a task into local
`main` to prepare either validation stage. If the target base or executable
content changes during review or queueing, verify executable-tree equivalence
and rerun affected suites before landing.

If remote delivery is outside the authorized scope, hand off the task branch
with actual validation results and remaining work. No local-main integration
route is substituted. A `NOT RUN` record is an incomplete gate, not a pass.

After remote landing, synchronize local `main` only when safe. If the primary
checkout is dirty, on an unrelated branch, or cannot fast-forward, preserve it
and report the blocker rather than resetting or creating a local task merge.
Verify landing according to the repository-permitted merge strategy before
cleanup. Use `git branch -d`, never force deletion of an unmerged branch.

Remove only your own clean merged worktree and branch. Dirty or locked state
must be resolved without forcing removal, discarding unrelated work, or
creating an unauthorized commit. Report any cleanup blocker.

---

## 6. Definition of Done

A change is **Done** when all applicable conditions are true, respecting an
explicit branch-only or draft-only delivery scope:

1. A dedicated request branch and worktree were created from current
   `origin/main`.
2. Code (or doc) implements the planned change.
3. All impacted specs are updated.
4. E2E scenarios are documented (or confirmed not needed per §3).
5. Applicable targeted checks pass. Code-bearing changes have required
   task-candidate E2E from the request worktree with candidate/base/environment
   recorded. Before landing, the actual PR integration candidate passes required
   validation; reused evidence proves executable-tree equivalence. `NOT RUN`
   leaves a required gate incomplete, and failed required suites block landing.
   `verify:ui:*` runs only when explicitly requested in the current task.
6. If the user requested a commit, the reviewed change is committed with a
   conventional subject, blank line, and body; otherwise no commit is required.
7. BOARD is updated if a milestone deliverable completed.
8. No secrets or local data are present in the diff or commit.
9. Authorized remote delivery uses the task-branch push and PR/MR route; landing
   occurs only through required checks and reviews into remote `main`. Narrower
   requested handoffs state any outstanding integration work. No task is merged
   into local `main` to prepare E2E.
10. After remote landing, local `main` is safely synchronized and the landed
    change verified, then the clean own worktree and merged local branch are
    removed; any synchronization or cleanup blocker is reported.
11. If a GitHub issue was linked: its claim was verified; authorized issue
    follow-up uses its language and closes it only when conclusive.
12. If a GitHub pull request was linked: its direction was reviewed, sound
    contributor work and authorship were preserved, and no landing gate or
    draft restriction was bypassed.
13. If launch was requested after delivery: the app was built and started from
    the integrated `main` checkout and its development environment.

### Release / version-tag gate

When the change is a **stable app version release** (version bump + tag),
Definition of Done also requires, **before** the tag, that every
version-bearing surface describes the new version: the shipped-locale in-app
changelog entries in `packages/shared/src/changelog.ts` (English and every
shipped product locale, with aligned highlight counts) with its `changelog.test.ts` list, every workspace
`package.json` (including `docs/package.json`), the Cargo workspace version and
`host-core` lockfile entry, `APP_VERSION`, and the release line stated in
`README.md` + `README.zh-CN.md`. `node scripts/check-release-docs.mjs` must
pass; `scripts/release.mjs` runs it and refuses to tag otherwise. See
[06-release-runbook.md §4.1](06-release-runbook.md#41-mandatory-release-version-surface-gate-d164--d260),
D164, and D260. GitHub release notes are not a substitute.

---

## 7. Forbidden Practices

| Practice | Why |
|---|---|
| Committing secrets | Security violation |
| Committing without a user request, including an automatic WIP commit | Violates R2 and `AGENTS.md` commit authorization |
| Changing behavior without spec update | Violates R1; specs become unreliable |
| Skipping e2e doc for user-visible changes | Violates R3; traceability gap |
| Landing a code-bearing change without required task-candidate and PR integration validation | Violates R7; `NOT RUN` or failed required suites do not satisfy the gate |
| Treating the full local test/check suite as an automatic pre-push requirement | Ignores risk-based validation and delays delivery without evidence of need |
| Developing or creating development commits on `main`, or pushing it directly | Violates R4; bypasses isolation and review gates |
| Developing a new request in the primary checkout or another request's worktree | Violates R4; mixes task files and local state |
| Reusing a request branch for unrelated work | Mixes request scope and weakens traceability |
| Merging a task into local `main` to prepare E2E or using it as a temporary integration branch | Violates R4 and `AGENTS.md` isolation and delivery order |
| Leaving a merged request worktree on disk | Violates R4; stale worktrees accumulate and invite cross-request contamination |
| Modifying baseline frozen decisions without ADR + version bump | Baseline is frozen; changes need formal process |
| Committing generated artifacts that CI should rebuild | Repo bloat, merge conflicts |
| Mixing multiple logical changes in one commit without clear message | Loss of history granularity |
| Implementing a linked GitHub issue without verifying the problem exists | Violates R5; wastes work on invalid or already-fixed claims |
| Closing a linked issue without a conclusive outcome or task authorization | Violates R5 and the issue-intake policy |
| Replacing sound contributor work or requesting a restart for minor completeness issues | Violates R6; preserve work and authorship with minimal landing fixes |
| Merging a sound PR despite failed build, typecheck, relevant tests, required E2E, security, data-safety, protocol, conflict, or draft gates | Violates R6; sound direction does not waive landing gates |
| Merging a linked pull request whose principle is unsound or that introduces a harm blocker | Violates R6; unsafe or wrong-direction changes must not land |
| Force-pushing a contributor's branch to land a linked pull request | Violates R6; landing fixes go on top of the author's commits |
| Tagging a stable app release without updating `packages/shared/src/changelog.ts` for every shipped locale | Violates D164 / D345 / release runbook; in-app What's new is empty for that locale and version |
| Tagging a stable app release while `README.md` / `README.zh-CN.md` still state an older release line, or bypassing `scripts/check-release-docs.mjs` with `--skip-docs-check` | Violates D260 / release runbook; published documentation advertises a version the release no longer matches |
| Reusing E2E solely because a branch is named `main`, or treating `NOT RUN` as passing | Violates R7; results require executable-tree equivalence and applicable suite/environment evidence |
| Running `verify:ui:*` without an explicit request in the current task | Violates `AGENTS.md` Desktop-instance authorization |

---

## 8. Acceptance Criteria for This Workflow

This workflow spec itself is accepted when:

- [ ] R1/R2/R3/R4/R5/R6/R7 are stated clearly and cross-linked to relevant specs.
- [ ] Development loop is documented and referenced by `AGENTS.md`.
- [ ] Spec update matrix covers all change types in the baseline.
- [ ] Commits require a user request, explicit staged paths, and a conventional
      subject plus explanatory body under `AGENTS.md`.
- [ ] Every development request uses one dedicated branch and worktree from
      current `origin/main`; resumed work stays in that request's worktree.
- [ ] Request worktrees reuse environment resources where safe without
      committing local state.
- [ ] Targeted checks, diff review, authorized commit, task refresh, and required
      task-candidate E2E precede the authorized branch-push and PR/MR route.
- [ ] PR integration validation covers the actual merge ref, queue, or equivalent
      trusted synthetic candidate against current target `main` before landing.
- [ ] Evidence reuse requires an equivalent executable tree with applicable
      suites and environment; branch names are not gates.
- [ ] Remote `main` merges retain build, typecheck, test, required E2E, security,
      data-safety, protocol, conflict, review, and draft gates.
- [ ] Local `main` is synchronized after remote landing; only then is the clean
      own merged worktree and branch removed. No local-main E2E preparation merge.
- [ ] `NOT RUN` records a limitation and incomplete gate; failed required suites
      block landing. `verify:ui:*` requires an explicit current-task request.
- [ ] Local validation follows risk and applicable gates; docs-only work verifies
      links, paths, commands, and facts without requiring unit tests.
- [ ] Definition of Done is complete and actionable.
- [ ] Forbidden practices list covers known risk areas.
- [ ] `AGENTS.md` points to this doc, `04-e2e-test-plan.md`, and `05-change-checklist.md`.
- [ ] Linked issues are verified before implementation; authorized issue
      follow-up uses the issue language and closes only when conclusive.
- [ ] Linked PRs are reviewed for sound direction; contributor work and
      authorship are preserved and required landing gates remain intact.
- [ ] All indexes updated (NAV, delivery README, spec README, docs README, BOARD).
