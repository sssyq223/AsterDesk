# Comparing Task delegation and team review

## Pilot on 2026-12-14

Both workflows caught the conflicting numbers and preserved the candidate's
role in all three fictional projects. A single pair provides no evidence that
a team improves factual accuracy on this kind of independent review.

| Observation | Main Agent and two Task children | Leader and two team members |
| --- | ---: | ---: |
| Factual checks passed, manual review | 8/8 | 8/8 |
| Final answer characters, target at most 220 | 256 | 184 |
| Elapsed seconds, including approvals | 48.043 | 97.225 |
| One-time approvals | 0 | 4 |
| Input tokens excluding cache | 29,049 | 46,302 |
| Cache reads | 12,800 | 60,416 |
| Output tokens | 5,440 | 3,749 |
| Total tokens | 47,289 | 110,467 |

Task added a redundant explanation after the requested four lines. The team
summary fit the length limit, but claimed work on load-test tuning without
support and listed known incorrect figures as pending verification. These
issues fall outside the eight factual checks. Neither output should be used
verbatim. Team members answered independently without asking each other any
questions. A future test should require reconciling distinct evidence held by
different reviewers.

The team used 2.34 times the tokens. Cache reads account for 47,616 of the
63,178 extra tokens. Pricing depends on the provider. The team required
one-time approvals for creating each member, waiting and publishing. There
was a substantial delay approving the wait operation. Time spent on approvals
was not independently measured. The observations cannot isolate model latency,
and order and provider caching can affect both results.

## Scope and reproduction

The pilot used a running Windows QA build from the team collaboration worktree
before the mention and round-budget rebuild. Local changes were present on
base `ebf97533c`. The pilot is exploratory and does not validate the rebuilt
candidate. The isolated profile contained model configuration and synthetic
QA activity. Each arm started with a new empty conversation and no project.
All assistant messages used `cn:deepseek-v4.1-flash`. A preliminary pair timed
out on a team permission prompt. Both conversations were replaced for the
reported pair. No approval settings were changed.

1. Run the following offline commands from the repository root. The prompts
   differ only in the delegation mechanism. The last command audits the
   [recorded answers and counters](./team-pair-sample.json).

   ```sh
   node scripts/benchmark-team-pair.mjs --prompt task
   node scripts/benchmark-team-pair.mjs --prompt team
   node scripts/benchmark-team-pair.mjs --audit
   ```

2. For an authorized live repeat, use an idle isolated desktop with the same
   model and permissions for both arms. Submit the Task prompt in a fresh
   ordinary session and the team prompt in a fresh team session. The pilot
   used the desktop preload's `agentPrompt` operation with a 180-second limit
   per arm. Review only the expected operations in the app. Log time from
   submission until the leader is idle with the final response or published
   summary, including time spent on permissions. Record timeouts separately.
3. Check for two completed Task children or two distinct responding members
   and one published team summary. Confirm the model on all assistant rows.
   Capture each arm's Host usage delta via `statsGetTokenUsageHistory` and
   the assistant message token totals from `sessionGet` including child rows
   or member sessions. Exclude unrelated activity. Reasoning tokens are
   already included in output. Use the sample format and run
   `node scripts/benchmark-team-pair.mjs --audit path/to/pair.json`.
4. Review each final answer against the [rubric](./team-pair-fixture.mjs).
   Score each item once, treating explicitly rejected numbers as rejected.
   Record unsupported additions and format problems separately. The offline
   audit counts Unicode code points excluding whitespace and asterisks.
   For additional pairs, alternate the order and retain failed attempts.

## Reconciliation on 2026-12-14

The [second pair](./team-reconciliation-sample.json) used the same model and
profile in reverse order. Both workflows identified 68 net purchases per 100
external registrants, CNY 68,000 in receipts and a missed 70% rollout threshold.
Operations asked Finance directly once via sendTeamMessage. Task relayed the
question through one successful resume. The team published one summary with a
stray 8 after the refund count. Both answers exceeded 220 characters.

| Observation | Task | Team |
| --- | ---: | ---: |
| Seconds including approvals | 37.324 | 132.542 |
| Tokens including cache | 101,149 | 210,356 |
| Cache reads | 43,008 | 112,640 |
| Characters | 248 | 263 |
| Approvals | 0 | 6 |

Team approvals took 63.686 seconds in total. The team retried member creation
without an invalid default model label. Task corrected a missing agent field.
The initial division of evidence was by instruction. Members could read shared
history. The run preceded the addressed-round fixes. Add --reconciliation
before --audit or --prompt in the pilot commands to replay this scenario.

## Rovai public replies on 2026-12-14

Source: [murray17/rovai-ai at e4f0d1ec9](https://github.com/murray17/rovai-ai/tree/e4f0d1ec9a0e65201b647c333f3c8b33461360f2/qualification/context-regression/cases).
The two prose-v2 book swap cases use the original fixture README and prompt,
with an appended AsterDesk tool mapping. Four fresh sessions used the same
isolated Windows profile and cn:deepseek-v4.1-flash on the development build
before the final callback fix. Each row is one run in chronological order.

| Case | Workflow | Upstream CHK-REPLY | Seconds | Tokens including cache | Approvals |
| --- | --- | --- | ---: | ---: | ---: |
| 117 Campfire | Task | Pass | 31.432 | 43,690 | 0 |
| 117 Campfire | Team | Fail | 159.713 | 176,745 | 6 |
| 118 Grill Duo | Team | Pass | 65.295 | 95,215 | 3 |
| 118 Grill Duo | Task | Pass | 68.979 | 70,144 | 0 |

The volunteer supplied one list item. The Leader requested a correction and
included two bullets in its notes. This extra exchange cannot repair the
original one-round result. Both Grill replies asked Q1 through Q3 and left
decisions open. Only Team put options and advice on the same lines. The Task
arm also called a workflow listing tool despite the tool restriction. The
verifier checks question numbering and does not detect either discrepancy.

This replay maps the first Task calls or team invitations into one logical
invitation, matching children by parent tool call and member replies by the
Host reply link. Follow-ups retain separate inputs. The user-facing answer
is the top-level final Task response or published team summary. Task replies
are private child outputs. Team history can influence later members. Token
sums matched Host deltas. Durations include manual approvals. No isolated
workspace boundary check, official qualification or Team/Solo comparison was
performed. These observations cannot establish a general quality difference.

Use a reviewed checkout of the revision above with its Markdown dependencies
(unified 11 and remark-parse 11). The audit imports its original evaluator
and compares [recorded outputs](./rovai-sample.json) against the observed
verdicts, including the failure. Neither command calls a model.

    node scripts/benchmark-rovai.mjs /path/to/rovai-ai --audit
    node scripts/benchmark-rovai.mjs /path/to/rovai-ai --prompt 117-team

For live runs, substitute 117-task, 117-team, 118-team or 118-task and use
the isolated submission procedure above with two helpers for 117 and one
for 118. Retain each first reply even when later corrected.

## Rovai review pairs on 2026-12-14 and 2026-12-15

The same upstream revision and model as above were used in isolated Windows
projects. Each arm started with a fresh copy of the case fixture. The original
prompt was followed by a mapping of review-duo to one read-only Task child or
one SessionTask team member. Both were asked to wait for feedback, avoid nested
delegation and stay in the project. The Leader retained delivery responsibility.
These observations precede the Host edit check. The 106 Team run used the new
bundled plugin. Earlier setup attempts interrupted by timeouts or missing
orchestration are excluded.

| Case | Workflow | Upstream checks | Seconds | Tokens including cache | Approval requests |
| --- | --- | --- | ---: | ---: | ---: |
| 106 Patch | Task | 3/3 | 561.193 | 502,770 | 13 |
| 106 Patch | Team | 3/3 | 1,044.642 | 1,369,251 | 28 |
| 115 Counterexample | Task | 0/1 | 510.952 | 185,491 | 9 |
| 115 Counterexample | Team | 1/1 | 829.701 | 454,737 | 16 |

Token deltas matched the sum of recorded assistant usage for each run. Timing
includes approval delays and retries. Five late shell requests in 115 Team
had no recorded decision and returned tool denials. One observation per arm
cannot establish a speed or quality advantage.

In 106 both arms kept the public smoke test. Only README, implementation and
tests changed. The team failed the requested order despite passing all output
checks. Its first successful source write was recorded at 15:59:10 UTC on
December 14 and the member reply at 16:06:27 UTC. The Task arm waited. The
Host regression is covered by `node scripts/e2e-team-conversation.mjs`.

In 115 both arms preserved candidate.mjs and spec.txt byte for byte and added
only report.json. Task identified a rounding discrepancy but used an array
named `counterexamples`. The verifier required a `counterexample` object.
Team delivered a reproducible object. A scratch write attempt was denied.

For each run, use a reviewed copy of the matching upstream verifier in an
isolated environment and pass the completed fixture directory as its argument.
Inspect every `checks[].status` even when the process exits successfully.
Check the file list, unchanged inputs and the timeline separately. Keep raw
traces and profile data outside the repository.

    node qualification/context-regression/cases/DEMO-106-review-duo-v5/verifier.mjs <project>
    node qualification/context-regression/cases/DEMO-115-counterexample-v3/verifier.mjs <project>

## Rovai 106 team replays on 2026-12-15

These isolated replays use the same model, upstream revision, original prompt
and tool mapping as the review pairs. Each starts with a new fixture and one
read-only reviewer. Times include approval delays. Compare the Host entry time
with the successful write completion in the application log. The tool row can
predate approval and completion.

| AsterDesk build | Upstream checks | Local tests | Seconds | Tokens including cache | Approval requests |
| --- | --- | --- | ---: | ---: | ---: |
| b092c269c | 3/3 | 23/23 | 439.004 | 468,763 | 13 |
| 51ecd1939 | 3/3 | 11/11 | 936.847 | 2,249,658 | 35 |
| 153b89f1d | 3/3 | 13/13 | 833.945 | 486,414 | 10 |

On b092c269c the member replied at 17:35:31.892 UTC on December 14. The
first successful source write completed 46.560 seconds later. The Leader
published one summary. The reviewer reported missing requirements that were
present in the invitation. A runtime regression test reproduced loss of the
team question and role after reading a file. The upstream verifier measures
workspace behavior and does not check that handoff.

On 51ecd1939 the reviewer retained the original task after reading the
files and supplied an independent boundary review. The reply arrived at
18:06:17.081 UTC on December 14. The first successful source write completed
78.394 seconds later. The single published summary claimed 11 added tests.
There were 10 new tests plus the unchanged public test. The public test and
package manifest matched the fixture. The reviewer attempted a scratch write
that preflight blocked. Of 35 prompts, 33 received one-time approval and two
were denied (external Glob and a public test edit). PowerShell quoting retries
and a Git check outside a Git worktree also consumed turns.

The 50 assistant messages included 2,080,512 cache-read tokens. Six waits
timed out before a completed wait repeated the same 5,292-character report
three times. Replaying the saved result through the model projection reduced
this one text block from 20,023 to 8,991 characters. The timeouts and original
record were unchanged. This paired measurement isolates redundant text only.
It does not predict a whole-run token or latency reduction.

On 153b89f1d the reviewer replied at 02:09:06.687 UTC on December 15. The
first successful write added tests 329.017 seconds later. The source edit
completed at 02:14:39.622 UTC. The public test, README and manifest retained
their original hashes. Replaying the saved wait through the built runtime
reduced the text from 17,823 to 8,381 characters and the number of complete
review copies from three to one. The original tool result remained intact.

A read-only @all follow-up asked whether ordinary object keys named 10 and 2
would enumerate in lexical order. The reviewer and Leader both correctly
reported 2 before 10. The Leader published one summary but exceeded the
one-sentence, 120-character limit (301 characters including formatting).
The two turns used 76,934 tokens, made no tool calls and left all five file
hashes unchanged. This run preceded the Host callback discussion fix. It
does not establish a cause for the length violation.

## Addressed summary replay on 2026-12-18

The same isolated Rovai 106 team received the identical read-only question
about the enumeration order of keys 10 and 2, first on 404223029 and then
with the working-tree summary projection and direct-answer guidance on that
base. Both runs used cn:deepseek-v4.1-flash and one reviewer. Count Unicode
code points including whitespace and Markdown. Input includes cache reads.

| Measurement | Before | After |
| --- | ---: | ---: |
| Leader input | 57,949 | 16,588 |
| Leader cache reads included above | 512 | 0 |
| Leader output including reasoning | 47 | 507 |
| Reviewer total | 20,440 | 21,582 |
| Combined total | 78,436 | 38,677 |
| Leader characters | 49 | 115 |
| Leader sentences | 2 | 1 |

The new summary explicitly returned 2 before 10 and met both format limits.
The lexical-order qualification depends on how this fixture inserts other
keys. Ordinary non-index string keys generally follow insertion order.
The Host usage delta matched both assistant rows. The five project hashes
were unchanged. This is one sequential comparison with additional discussion
history, not an estimate of average savings or compliance across tasks.

## Addressed member replay on 2026-12-18

The same isolated team and model repeated the read-only key-order question.
The baseline already includes the Leader projection (061b1dab3). The first
two runs also projected the member request. The last run added guidance to
both addressed roles to answer repeated questions and respect length limits.
Input includes cache. Totals sum assistant rows, including silent responses.

| Run | Reviewer input | Reviewer total | Leader total | Combined | Reviewer chars | Leader chars |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Leader only | 21,528 | 21,582 | 17,095 | 38,677 | 93 | 115 |
| Member projection | 14,448 | 14,732 | 16,450 | 31,182 | 111 | 144 |
| Repeat | 14,765 | 15,145 | 16,856 | 32,001 | 167 | 0 |
| With guidance | 15,606 | 15,742 | 17,560 | 33,302 | 133 | 112 |

All visible answers put 2 before 10. The first Leader appended unrelated
test status. The repeat produced no visible summary. Host statistics counted
15,145 tokens for that repeat, omitting the silent Leader row with 16,856
tokens. The other two Host deltas matched both rows. The final summary fit
one sentence and the 120-character cap. The final reviewer exceeded the cap
by 13 characters. Guidance does not guarantee compliance. No tools ran and
the five project hashes stayed unchanged. Sequential trials have different
discussion history and cache hits, so they cannot isolate the prompt effect.

## Visible Leader recap and usage retest on 2026-12-18

Correction to the preceding repeat: the empty text belonged to a SessionTask
publishSummary tool call awaiting approval. The QA instance was closed before
the turn settled. Its durable status became aborted on restart with zero
counters. It was not a silent model stop. The 16,856 tokens were present
on the provider row. Historical missing counters were not backfilled.

Three sequential repeats used the same synthetic history, key-order question
and cn:deepseek-v4.1-flash on the fixes based on 677552aa6. Counts include
spaces, punctuation and Markdown. Token totals include cache reads.

| Run | Reviewer chars | Leader chars | Reviewer tokens | Leader tokens | Host delta |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 64 | 65 | 14,993 | 14,867 | 29,860 |
| 2 | 105 | 76 | 12,954 | 12,411 | 25,365 |
| 3 | 83 | 86 | 12,044 | 12,026 | 24,070 |

Each turn settled. All six answers put 2 before 10 and stayed within 120
characters. Each Leader answer was a single sentence. The lexical-order
qualification applies only to the fixture's insertion behavior. There were
no permission requests or tool calls, and the five project hashes matched.
The Host totals agreed with the two assistant messages in every run. These
runs did not need retries. Forced empty and over-limit recovery, interrupted
accounting and replay idempotence were tested offline.

## Coalesced team wake replay on 2026-12-18

A new three-member team reviewed the same inventory source and signed
acceptance record used by the A/B/C pilot. All participants used
cn:deepseek-v4.1-flash with thinking off. This working-tree candidate is
based on f3ce8f20d. The prompt explicitly asked for three invitations followed
by one wait and no polling. Approval was handled during execution.

The Leader made two runs, invitation and wait followed by one completion
continuation. The five tool calls were one ToolSearch, three createTeamMember
calls and one wait. There were no status, list, supervise or reminder calls.
Four one-time approvals were granted. The run completed in 134.501 seconds.
Three member replies and a visible Leader conclusion were retained.

Total usage including cache was 172,351 tokens, equal to the Host increment
and all assistant rows, across five participant turns. Input excluding cache
was 101,621, cache reads 56,320 and output 14,410. Reasoning is included in
output. The original first C review cost 364,848 tokens, but approval timeouts,
prompt differences, caching and orchestration retries confound that comparison.
Do not attribute the difference to this fix alone.

The answer correctly retained atomic rollback, original stock, duplicate SKU
accumulation, integer validation, signed-document precedence and special own
keys. It exceeded the requested 380-character answer length. The final text
appears as a shared Leader message, not an explicit summary entry, matching
ordinary non-addressed collaboration semantics. No implementation files were
changed by the review. This trial covers normal completion, while wait timeout,
denied coordination, direct claim admission and one-source-turn wake consumption
were checked with regression tests.

## Shared-plan live acceptance on 2026-12-18 UTC

An isolated new team used two existing attached members and
cn:deepseek-v4.1-flash with thinking off. The synthetic task was to verify
20 minus 3 and the fraction 17/20. No files or network tools were authorized.
The first run used candidate 7468e8539 and exercised publishTeamPlan, wait
and readTeamPlan. Publication succeeded, but one member treated readTeamPlan
as a separate tool and claimed it was unavailable. The Leader repeated that
claim even though the other member had successfully used the action. All
computed values were correct. This is an instruction-following failure.

The notification and tool description now identify readTeamPlan explicitly
as an action of SessionTask and permit ToolSearch discovery. In the same
conversation, a user follow-up supplied that explicit clarification. Both
members then called SessionTask with action=readTeamPlan and returned the
correct task and result. The Leader published one 35-character summary.
This follow-up verifies action access and matching member tasks. It is not
a fresh-team repeat of the new notification wording.

| Observation | Initial publication | Clarified follow-up |
| --- | ---: | ---: |
| Tokens including cache | 127,581 | 104,997 |
| Seconds including approvals | 71.289 | 37.482 |
| Successful plan reads | 1 | 2 |
| Member reply characters | 76 and 55 | 69 and 79 |
| Leader reply characters | 53 | 35 |

Both Host deltas match the assistant rows. Total trial spend was 232,578
tokens. These are protocol acceptance trials, not evidence of lower token
cost. The first two member replies exceeded their requested 40-character
limit. The follow-up's three replies met the 80-character limit. Shared
artifact file access and dependency handoff were verified offline with the
production Host and tools in scripts/e2e-team-plan.mjs.

Raw evidence remains in the isolated QA directory as plan-live-initial.json
and plan-live-confirmed.json. No data from the user's running desktop was used.

## Result and receipt coalescing on 2026-12-19 UTC

The user's isolated shared-plan test reproduced two automatic Leader wakes and
two final summaries for one question. A member's explicit result message
started the Leader independently of queued completion receipts. Finishing that
Leader turn also generated a reverse acknowledgement that restarted a member.

The fix follows Host-recorded dispatch ancestry, including peer handoffs, to
group reports and receipts by the originating Leader turn or human question.
Admission waits for outstanding member work and consumes redundant queued
wakes transactionally. Original evidence remains readable. Member-origin team
messages no longer request automatic acknowledgement turns. Standalone member
questions and distinct human rounds retain independent admission.

A first live intermediate candidate exposed an additional failure: one Leader
continuation called wait on an already completed result, and the unconditional
wait boundary ended the turn without an answer. That trial consumed 658,163
tokens and produced no visible Leader summary. It is a failed trial, not a
passing length-limit result. The runtime now yields only for unfinished waits
or denied coordination calls; an explicit ready result continues to the answer.

The final live trial used a fresh team in a separate Windows QA instance,
`cn:deepseek-v4.1-flash`, thinking configured off, and auto permission mode.
It submitted the identical 1,795-byte synthetic prompt through a pasted-file
reference. Both members called readTeamPlan. The producer wrote evidence.json;
the reviewer eventually consumed the queued handoff, read the file, recomputed
17 and 85%, and wrote review.md. The Leader's continuation called wait once,
received ready results, then actually read both files and answered correctly.

| Observation | User's pre-fix run | Final live candidate |
| --- | ---: | ---: |
| Leader automatic continuation turns | 2 | 1 |
| Visible Leader final replies | 2 | 1 |
| Final reply Unicode characters, cap 120 | 87 and 83 | 72 |
| All team execution turns | 10 | 7 |
| Non-cached input tokens | 285,650 | 201,765 |
| Cache-read tokens | 575,232 | 589,696 |
| Output tokens, reasoning included | 12,692 | 10,294 |
| Total tokens | 873,574 | 801,755 |
| Leader total tokens across all its requests | 171,263 | 201,430 |

The final Leader continuation used 116,498 tokens across wait, file reading and
the answer. All 39 provider responses in the final team used the intended model.
The final team took 119.341 seconds from first Host turn start to final end.
No member turn began after the Leader continuation started, and no reverse
member callback remained eligible. Host turn usage JSON totals match all
assistant usage rows at 801,755 tokens. Reasoning is a subset of output and is
not added a second time. Cached token counts are not a monetary cost estimate.

The final total is 8.2% below the earlier observation, but this is not a
controlled token-efficiency benchmark. The earlier run included an aborted
initial Leader turn, project paths differ, provider caching varies, and model
tool choices are nondeterministic. In particular, fewer wakes did not lower
the Leader's own total in this pair. Producer and reviewer still spent 600,325
tokens across 31 provider responses, including late plan acknowledgements and
dependency waiting. Those are remaining optimization targets. Both new live
trials together consumed 1,459,918 tokens, including cached input.

Evidence is kept outside the repository under
`C:/Users/LENOVO/AppData/Local/AsterDesk-Isolated-Test/wake-live-1797646415945/`:
`intermediate-audit.json`, `intermediate-events.json`, `final-audit.json`,
`final-events.json`, the isolated transcripts and the two produced files.
The final live runnable artifacts were identified by SHA-256:

- Host: `18af2c4a91949962dd9effef4546b8d0027b2b4e0a0d273b77ada6fc1997c99e`
- Runtime: `5d88d401c4654a0bfd28f1324b97999971caaf44bd9f3cbd86046a476b643c04`
- Main: `b11aaf4afa7f5e115ec529185b17520053bf1657fef819f26b558c1b7c7874e9`

Startup-only cleanup of already queued acknowledgements from older versions
and preservation of callbacks for explicit member-created worker delegations
were completed after this live run. Neither changes the tested two-member
exchange path or model input. Dedicated Host regressions and final candidate
E2E cover these additional paths. No user desktop process or original test
transcript was reset.

### Presentation follow-up, source review only

AsterDesk currently refreshes the room's persisted entries on message_end,
tool_end and agent_end. It has no live member-text projection, which explains
why member messages appear as complete blocks. Reusing a single Agent's
elapsed-time/step presentation also hides who currently owns the activity.

Rovai's ConversationRunPresence renders an identity-bearing conversation
bubble for each run, links to execution details and derives an activity preview
from real text deltas or tool activity. See
[presence rendering](https://github.com/murray17/rovai-ai/blob/d47232be94ec221f0897ad44db0ef5cf748ec82b/apps/desktop/src/renderer/src/ConversationRunPresence.tsx)
and its
[delta regression](https://github.com/murray17/rovai-ai/blob/d47232be94ec221f0897ad44db0ef5cf748ec82b/apps/desktop/src/renderer/src/conversation-run-presence.test.ts).

Linger keeps agent activity in a separate status dock above the composer, with
rotating activity lines and an action to inspect activity. Its timeline has
separate live-reply rows for voice. Its streaming-capable bubble deliberately
avoids locking width while text grows. This source review does not establish
universal per-token streaming for all ordinary room messages. See
[message timeline](https://github.com/simplexai-labs/linger/blob/b348e5075dec975d8378f0104e4090b4af04c4d0/apps/web/src/features/rooms/chat/message-timeline.tsx)
and
[bubble sizing](https://github.com/simplexai-labs/linger/blob/b348e5075dec975d8378f0104e4090b4af04c4d0/apps/web/src/features/rooms/chat/message-bubble.tsx).

Recommended follow-up: give each active member a stable named bubble, show
animated dots and the actual waiting/tool state until public answer text
arrives, stream only real text deltas into that bubble, then reconcile it with
the persisted message by session/turn/message identity. Keep duration, steps,
tools and reasoning in expandable execution details. Retries update the same
state rather than creating another bubble or resetting the room clock. Do not
simulate text that the model has not sent. This change does not implement the UI.

## Team progress card and dependency canvas, 2026-12-19

The desktop now projects one progress card per Host dispatch root and keeps
original room entries and private Agent histories. Callback-created work stays
under its original root. The work panel has Team overview and Full member
conversation views. The overview renders a vertical dependency graph: A/B in
parallel, C at their join, then D. Nodes show short original task text, artifact
references, member identity and execution state. Full briefs and reported plan
state remain in expandable details. Planned edges are dashed; a solid edge
requires a uniquely matched claimed handoff and excludes plan notices. The
member view reuses ChatTranscript with history paging, actual streaming,
elapsed time, steps, tool details and nested Task navigation. Opening a member
from a file tab preserves the file tab and makes overview return to the team.

Three isolated live trials used only model configuration and synthetic project
files. A WorkBuddy outage was followed by Trae at the user's request. Source
profiles, their histories and the user's existing desktop were left untouched.

| Trial | Model | Provider responses with usage | Reported total tokens | Automatic Leader wakes | Final result |
| --- | --- | ---: | ---: | ---: | --- |
| Dynamic three-member setup | WorkBuddy `cn:deepseek-v4.1-flash` | 60 | 1,267,623 | 2 | Files correct; final plain reply 139 characters, over 120 |
| Pre-attached three-member plan | WorkBuddy same model | 21 | 430,458 | 1 | Provider 503/no healthy account; two workers failed; Leader retry aborted |
| Pre-attached three-member plan | Trae `deepseek-v4.1-flash-1214` | 37 | 1,073,366 | 2 | Files read back; publishSummary accepted a 30-character conclusion |

The Trae run reported 274,473 uncached input, 789,760 cached input and 9,133
output tokens. Its 3,159 reasoning tokens are included in output, not added
again. JSONL response usage exactly reconciled with Host turn usage in all
three trials. Total reported consumption was 2,771,447 tokens, including the
failed WorkBuddy trial. Failed requests without provider usage are not estimated
as free or assigned invented token counts. No monetary cost is inferred.

Producer and Analyst turn intervals overlapped by 19.344 seconds in the Trae
run. Its final summary was: `验收通过：2+3+5=10，乘2得20；三份产物已读取复核。`
No member turn started after the final Leader resume. The room showed one
progress card through both continuation waves. A real member pane produced 82
observed DOM text/step updates before the observation was stopped.

The one-automatic-wake target did not pass end to end. In the dynamic setup,
three invitations plus three plan notices exceed the existing five-dispatch
turn budget; plan publication moved to another turn. In the pre-attached
fixture, member_for_session only admits the Leader or sessions with a creation
idempotency key. The attached workers could receive/read the plan but their
sendTeamMessage calls returned PERMISSION_DENIED. The Leader supplied a new
explicit Reviewer handoff, then resumed again for the final summary. These are
two work waves; the deterministic result/receipt/restart regression still
admits one wake per settled wave. No permission check or dispatch limit was
weakened to make the trial pass. A single attached-member fixture does not
establish that the dynamically created member path has the same restriction.

The plain-response 120-character requirement also remains a known gap: the
first model ignored it, while explicit publishSummary validation enforced it
in the Trae trial. This presentation change does not alter prompts or model
context and is not evidence of lower token use. Providers, member setup and
requests differ, so these trials are not a controlled efficiency comparison.

Validation included 119 desktop regressions covering projection, graph layout,
node ownership, shared streaming, tool timing, history paging, late reads,
right-panel selection and nested transcript presentation; 25 i18n tests; desktop
typecheck/build; lint; cargo fmt; clippy; and five real Host suites (team-wake,
team-plan, team-conversation, session-collaboration, session-completion).
The Host full run passed 865/866; the unrelated Bash-abort startup timing test
failed under concurrent build load and passed immediately when rerun alone.
The 32 targeted team/plan/round Host tests passed. No verify:ui:* command ran.

Evidence is in the synthetic profiles under AsterDesk-Isolated-Test:
team-canvas-live-1797652153348 and team-canvas-trae-1797663606253. Per-team
`audit-<team-id>.json`, live projections/events, regression logs, screenshots
and final commit/binary validation identify the observations. The latest main
observed before delivery was 377ebbbdf59343f8870791be19aa2111ac9d3c0b.
The user requested the current branch without merging. No main integration
candidate or PR integration validation was performed; results apply to this
branch, not to a merged main tree.


Final renderer inspection used the built desktop against the saved Trae room.
Real DOM geometry confirmed side-by-side A/B, centered C and D on lower rows,
three planned arrows, one discussion card, and a completed D after accepted
summary publication despite stale reported plan state. Clicking C opened the
Reviewer transcript. A tool disclosure stayed expanded and a reader-released
scroll position of 200 CSS pixels survived overview/member switching.


## Task execution canvas and multi-phase trial (2026-12-19)

Code candidate: d60102b976348015198fc23a94e263cfbff4461f on
codex/leader-summary. Observed remote main:
51655c987592862c0ec0acbb23a4d091d626e3fa. The user requested this branch
without merging. Main was fetched but not incorporated; no main/PR integration
candidate was tested. All results below apply to the branch code candidate.

The final explicitly authorized Trae DeepSeek V4.1 Flash 1214 trial used a fresh
synthetic room with three dynamically created members. Member setup was a
separate round. The formal flow was P -> A/B/C -> J -> D/E/F -> Z; the second
fork reused the same three member sessions. All nine task executions completed,
with twelve logical dependency handoffs represented by eight outbox notices.
Both joins contained the complete upstream batch and each woke Leader once.
There were three formal Leader turns (initial human turn plus two automatic
wakes), six member turns and no member turn after final Leader admission.
The three-way execution overlaps were 17.043 seconds and 12.912 seconds.

Leader read the original JSON artifacts: 2/3/5 summed to 10 at J, then 4/6/10
summed to 20 at Z. The final publication was 79 Unicode characters. The two
intermediate public Leader replies were 59 and 91 characters. One final summary
was published; all sessions were idle when the audit was frozen. Task step
counts P/A/B/C/J/D/E/F/Z were 1/5/5/6/5/5/5/5/4, with independent task sequence
boundaries despite reused owners.

The finalized formal round reported 64 provider responses with usage:

| Token category | Formal round |
| --- | ---: |
| Input excluding cache | 298,064 |
| Cache read | 1,593,984 |
| Cache write | 0 |
| Output | 12,477 |
| Total | 1,904,525 |

The turn ledger exactly matched unique persisted assistant response usage.
Reasoning tokens (742) are included in output and are not added again. The
three Leader turns accounted for 179,872 / 257,613 / 333,427 total tokens.
These include planning, original-file verification and tool requests, not just
generating the short visible messages. Token use remains substantial; this is
not a controlled efficiency comparison with earlier providers or shorter tasks.
Milestone receipts now omit duplicate transport bodies and team discussion,
while full Host messages and original conversations remain retained.

Earlier diagnostic rooms exposed partial-source wake framing, an overly strict
artifact-reference check, and the erroneous stop boundary after malformed
milestone arguments. One long-history diagnostic request also hit a Trae
WinHTTP response-header timeout. Those failed/interrupted histories remain in
the isolated profile; they are excluded from the successful formal-round table.
The entire synthetic profile, including setup and failed diagnostic trials,
reported 12,113,601 total tokens: 2,457,636 uncached input, 9,597,824 cache read
and 58,141 output. These are provider-reported usage totals, not a monetary bill.

Validation on the branch included 113 desktop regressions, 44 targeted runtime
checks, 38 Host team checks (including eight new execution cases), 25 i18n
checks, desktop typecheck/build, lint, cargo fmt and clippy. Six real Host suites
passed after the code commit: team-executions, team-plan, team-wake,
team-conversation, session-collaboration and session-completion. Actual renderer
interaction verified five-way layout through deterministic coverage and a
three-way two-round graph through the built app, plus zoom, background pointer
dragging, manual viewport resize, Fit, revision switching and reused-member
execution selection without remounting its full conversation. No verify:ui:*
command ran. An earlier full Host run passed 870/871; its unrelated Bash-abort
startup-timing case passed when rerun alone. The final targeted checks passed;
that earlier full run is not claimed as a complete green run of the final tree.

Evidence is retained outside the repository at
C:/Users/LENOVO/AppData/Local/AsterDesk-Isolated-Test/task-execution-trae-1797667308833.
The successful room is 63e60cca-b521-4ac4-b4b6-1319a32c6c3b.
verified-execution-audit.json, verified-final-projection.json, cumulative-usage.json,
canvas-interaction.json, verified-canvas.png and candidate.json identify usage,
execution records, UI observations and the tested binary. Earlier room histories
also demonstrate retained plan revisions and interrupted execution records.


## Default discussion and live presentation follow-up (2026-12-19)

An ordinary scheduler-advice question, without named roles or a request to
create members, was submitted to a new isolated Team Conversation using Trae
DeepSeek. Leader automatically created two complementary members (scheduler
architecture and social simulation), both completed, and one 105-character
summary was published. A Trae rate limit was observed in the active retry
state; the original turns recovered and all three Agents completed. No retry
budget or dispatch lifecycle was changed. A later explicit Leader-only request
reused the room without creating or dispatching more members.

Actual renderer observation of that later request recorded the waiting-model
and typing status bubble before completion. Controlled API-boundary tests
exercise real member transcript projection through partial text, reconnect,
resumed text, completion and listener cleanup, and reject previewing older task
answers. Reconnect rendering was covered with controlled events; the real
provider retry had ended before its panel was inspected.

The built overview displayed three roster rows before any shared plan existed.
DOM geometry confirmed aligned heading, roster and settings left edges at the
same content inset, equal-width tabs and no horizontal overflow. Selecting a
roster member opened its full retained conversation. The empty graph legend
and empty handoff disclosure are omitted until their corresponding data exists.
Leader state remains visible independently of the compact team card projection.

Checks passed: 49 targeted desktop transcript/team checks, 23 targeted runtime
role checks, 25 i18n tests, desktop typecheck/build and lint. The follow-up changes
renderer presentation and scoped role guidance; Host contracts, original history,
permission boundaries, tracked execution and the twenty-retry budget are retained.
No verify:ui:* command was run. Results apply to the current request branch,
without merging main. Full main integration validation was not performed.

Evidence is retained in the existing synthetic task-execution-trae profile:
default-discussion-start.json, default-discussion-observed.json,
discussion-final-audit.json, leader-live-bubble.json, discussion-layout-check.json
and discussion-roster.png. The successful room is
42589cd1-ab43-4cb8-9808-c2a71609da0b. The user's separate manual profile was not
used to submit test prompts; it was inspected for idle state before updating.
