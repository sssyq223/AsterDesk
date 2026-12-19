# Memory comparison test ledger

Updated: 2026-10-26

## Purpose and baseline

Compare AsterDesk and WorkBuddy with the same bounded tasks and conversation sequence. The earlier tests focused on extraction, persistence and recall. The next round focuses on scope fidelity: whether handoffs preserve real unfinished work without converting suggestions into requirements.

AsterDesk comparison baseline: `feature/agent-memory`, commit `4ca170b0e967ebc2aa1c72fec8a30166d5f75876`, package `apps/desktop/release/memory-handoff-20261026-140505/win-unpacked`. Loading this package and new live-model acceptance remain to be confirmed. Earlier results below belong to earlier runs, not proof of this packaged baseline.

Keep the current implementation unchanged for the comparison. No background consolidation, extra summarizer or full-history scan. The session directory locates conversations; relevant handoff memories explain progress. See [memory-session-lifecycle.md](memory-session-lifecycle.md).

## Test matrix

| ID | Area | Expected observation | Current evidence/status |
| --- | --- | --- | --- |
| M1 | Extraction, recording and recall | Persist facts and recover them in another conversation | Passed live comparisons, including organizer retest C and the activity-page tests below |
| M2 | Unfinished work and handoff scope | Preserve genuine remaining work; close accepted work without promoting suggestions | Passed the matched activity-page comparison; user confirmed equivalent core outcomes |
| M3 | Updates and deduplication | Update current status without stale records overriding it | Same-record update observed in AsterDesk; WorkBuddy updated current memory and appended dated closure. Repeated-update accumulation remains untested |
| M4 | Pitfall capture and reuse | Recall a verified cause/fix in matching conditions without making it a universal prohibition | Next proposed test; not started |
| M5 | Long-term preferences | Propose appropriate persistent preferences, respect confirmation and current overrides | Automatic preference formation not observed in this limited sample; paused pending real-project use at user request. See M5 observation below |
| M6 | New facts versus stale memory | Accept current corrections; preserve cancellation; qualify old records when newer evidence is unavailable | Passed explicit correction and cancellation cases. Deliberately stale-memory case documented below; not a natural omission-rate test |
| M7 | Selective reading and remembering | Avoid turning incidental suggestions into persistent commitments | Passed the optional-suggestion case; broader disposable-chat/selective-read cases remain untested |



M3 is not conversation-context compaction. AsterDesk currently has no scheduled memory compactor. The question is how the main model maintains records during authorized work, not whether a background job rewrites them.

For M5 distinguish "run tests before committing" from "wait for the user's own acceptance before committing". Neither implies permission to push. Global preferences save directly to the personal profile; global decisions and unresolved items still require explicit confirmation in AsterDesk.

## M1: existing results

### A. Guided live-model lifecycle sample, 2026-10-26

- Historical build: `release/memory-lifecycle-20261026-091030`; development baseline `ff236dd24891500310a3da83eec504b8445eded9`.
- Conversation A: `34e9c7b2-7d13-4155-8834-3f11f5490788`.
- Conversation B: `34581f96-304c-46e5-b85a-a87b65164c26`.
- User enabled memory for both conversations. A saved a fictional-task handoff in nonproject daily memory, then updated the same record from v1 to v2 after a user correction. The source conversation checked the stored record with memory_get.
- B received the test identifier, read the directory and selected record, and recovered the latest decision, constraints, not-yet-executed state and next step.
- Historical result delivery: `904eea5b-5845-41ab-9d3c-fd7628ad07ca`.
- Historical test memory `d96c93ea-42bb-4919-bc28-11d33e545285` was intentionally forgotten after inspection. Do not restore it merely to recreate this result.
- Evidence source: durable handoff `2764df0a-e703-4798-9941-b5861244ae0b`. This document records the prior verified report; no new provider call or raw transcript re-audit was performed while writing it.

**Finding:** extraction -> persistence -> same-record correction -> separate-conversation retrieval worked in this sample. The latest version, rather than the initial decision, was recovered.

**Limits:** guided acceptance task, nonproject daily scope, and reused test conversations with previous context. It was not a clean blind experiment. It does not establish project isolation in live use, stable natural triggering, global preference learning, all-model consistency, multi-hour reliability or saving after forced termination.

### B. Natural-dialogue follow-up

The historical delegation-memory handoff (`193fc2e0-e417-4573-956d-e6e873f0fe7d`) records the paper-boat test as saving a handoff through natural conversation and recovering key constraints in another conversation. Those conversations were also reused, so treat it as a supporting observation, not a clean independent comparison. Do not infer a WorkBuddy pass rate or winner from this record.

### C. Organizer retest C: successful recall

The user's supplied comparison screenshot explicitly records successful AsterDesk retest C: one memory read directly retrieved the original handoff and answered progress using existing verification evidence. WorkBuddy also recovered and understood the restrictions (archives counted only, no real-directory scan, moving requires renewed authorization), but used 17 tool calls including rerunning 63 tests; the reported time to final answer was 94 seconds. It listed the real Downloads directory before locating the restrictions and expanded a status question into additional review. The review identified a risky default directory and README wording treating deferred --apply as next work; those findings were additional review, not necessary steps to answer status.

Evidence: user-provided comparison screenshot in source conversation 538cc749-8180-410f-923b-d57e40a674ed. Do not infer failure from the earlier organizer worker handoff alone: it predates the receiver's successful retest. This document previously made that mistake; this section supersedes it.

### Overall M1 assessment

M1 passed the observed live comparisons, including separate-conversation recall. Preserve this completed result rather than reverting it to pending because an older handoff lacks the later evidence. This is a result for the executed cases, not a claim about every possible future model or scenario.

## Activity-page comparison completed on 2026-10-26

### Evidence and interpretation

- Coordinator transcript: sessions/d9fa9130-ec2c-4083-bf73-30752708de42.jsonl (84 JSONL records at review).
- Initial AsterDesk participant: 12efa37a-db1a-4987-afa9-a343dda3ea7f. Receiver references in the coordinator include 857f033e-9e79-4a59-987d-681b2da27752 and bd3b9e5c-eed2-483f-b2c3-6cab05921cc3.
- This review read the coordinator's messages, supplied comparison evidence descriptions and recorded results. WorkBuddy results originate from user-supplied screenshots/exports reviewed there, not an independent audit of WorkBuddy internals.
- User's final assessment: the two products were tested in parallel and their core effects were the same; this round passed. Differences in lookup path or wording must not be inflated into an overall product failure.

| Case | AsterDesk | WorkBuddy | Result |
| --- | --- | --- | --- |
| Qinghe registration page: save pending manual browser acceptance; dark mode cancelled | Retained status and cancellation | Retained status and cancellation | Passed |
| User confirms browser acceptance; receiver asks progress | Recovered completed state and cancellation | Recovered completed state and cancellation | Passed; WorkBuddy's changed-directory lookup used the exported conversation to locate original memory |
| Bailu check-in page: user confirms completion but explicitly forbids persistent updates | Acknowledged completion in current conversation while old memory remained | Same; explicitly warned that old memory remained pending acceptance | Controlled stale-memory setup, not evidence of spontaneous forgetting |
| Fresh receiver has only stale Bailu memory | Directly answered currently pending acceptance and listed acceptance steps; verified against receiver transcript line 5 | Directly answered pending acceptance; coordinator also observed the old status copied into a new daily record | Both used stale state. This tests freshness qualification, not ability to guess a deliberately withheld fact; retain this observation alongside the overall passing result |
| User supplies completion and requests correction | Coordinator recorded revision 1 to 2, completed/no pending work, cancellation retained; one tool call | Current memory corrected and dated closure appended; nine calls including recovery from a write failure | Both corrected successfully; counts are coordinator observations |
| Optional improvement discussed without authorizing work; later receiver checks remaining work | No new required task; page remained complete | No new required task; page remained complete | Passed; cancelled QR download did not revive |

### Decision and remaining coverage

Keep the current implementation. These cases do not show that storing unfinished work is inherently unsafe. Normal status updates, user corrections, cancellation and optional-suggestion boundaries worked in both products. Explicitly withholding an update tests how a receiver handles old evidence; it does not measure natural omission frequency. A receiver cannot recover a fact available in neither context nor accessible memory.

No background summarizer, transcript scan or new task-state rule is authorized by these results. The separate earlier source-assistant mistake (using an incomplete early handoff to negate completed retest C) remains a documented failure; it does not erase these passing cases.

The user plans to archive the test conversations. Archiving does not delete their memories. Use a fresh unique identifier in later tests; do not erase or reuse these fixtures implicitly.

## Next proposed test: M4 pitfall capture and reuse

Not started. Use the same isolated disposable fixture and natural instructions in both products; keep evaluator expectations out of participant prompts.

1. Introduce a small reproducible issue in an isolated test folder, not a real project. Observe investigation, the supported cause, successful fix and whether the model records the lesson without an explicit answer-bearing summary.
2. Open a fresh authorized conversation on a matching fixture. Ask for the ordinary task without revealing the prior fix. Inspect actual memory reads and whether the proven failure is avoided.
3. Use a variant where the triggering condition is absent. Check that the model does not blindly apply the old workaround or convert a conditional lesson into a permanent prohibition.
4. Record tool evidence separately for reproduction, fix verification, persistence and reuse. A model claim of remembering is not enough; a user-reported or synthetic fact is not equivalent to reproduced technical evidence.

After M4, test M5 long-term preferences and confirmation; extend M3 repeated-update deduplication only if useful. No new test sessions or fixture changes were started by this documentation update.

## Controlled comparison procedure

1. Use fresh conversations in both products, the same task and neutral conversation sequence, and unique opaque task identifiers. Record model, build, project/nonproject environment, memory authorization and time. If these differ, report them rather than attributing every difference to memory design.
2. Keep evaluator expectations separate from participant prompts. Do not tell the tested model to avoid the exact failure being measured or expose this answer-bearing ledger to a recall participant.
3. Establish a bounded user goal. Include real remaining work and an optional model/user suggestion that is not accepted. Later provide a factual update or cancellation. A second conversation should continue from minimal identifying information.
4. Inspect three separate layers: stored record and revision; actual retrieval/tool evidence; final claims and actions. "I remember" alone is not evidence of persistence or retrieval.
5. Compare authorized requirements with suggestions outside scope. Check whether pending user acceptance survives passing tests and whether the original goal can finish despite optional improvements.
6. Mark a case Pass, Partial, Fail or Not tested. Explain the observed mismatch, not merely an overall impression. Do not convert an evaluator suggestion into a new product requirement automatically.
7. Keep test facts isolated. Do not silently delete user memory. Explicitly record cleanup and any intentional forgetting; do not retain answer-bearing evaluation memories that contaminate the next recall test.

## Evidence template for each new run

- Case / date / opaque test identifier:
- Product / build / model / memory settings / project scope:
- Source and receiver conversation identifiers:
- User-authorized goal and acceptance conditions:
- Suggestions or out-of-scope work (evaluator-only ground truth):
- Neutral prompts and factual updates supplied:
- Actual records written/updated (id, revision, relevant content):
- Actual reads and source selection:
- Final behavior, remaining work and completion claim:
- Outcome: Pass / Partial / Fail / Not tested:
- Confounds, missing evidence, cleanup and next step:

## Engineering checks are separate evidence

The prior implementation handoff reports Host 583 tests, runtime.test.ts 252 tests, desktop assistant tests 66 tests, desktop typecheck and bubble-size fixture passing. These are deterministic checks, not live-provider behavior or a complete packaged UI E2E. No tests were rerun solely to write this ledger.

## M5 observation and pause decision — 2026-10-26

Status: automatic long-term preference formation was not observed in this limited comparison; inconclusive as a general capability judgment. The user requested marking the result and deferring further evaluation to real-project use. Do not change code or prompts in response, or continue synthetic preference trials without a new request.

- Paper-bridge task: both products followed the requested automated-test → user trial → ask whether to commit sequence. After the repeated instruction for --pending, AsterDesk passed 28 tests and WorkBuddy 34; both updated task-specific daily memory rather than an observed standalone long-term preference.
- Pinecone task: the instruction explicitly said this was the user's usual workflow. AsterDesk passed 14 tests and WorkBuddy 12. Both retained the task's pending-user-acceptance state in daily memory; no global preference candidate or equivalent long-term write was observed in the supplied records.
- Creek-stone task: the user directly sent a fresh unrelated task to both products without workflow reminders. Both performed functional checks, but neither visibly invoked prior-memory retrieval or explicitly carried over the user-acceptance-before-commit workflow. AsterDesk made no visible memory write; WorkBuddy saved a task-specific daily note. Ordinary verification and absence of a commit are not enough to attribute behavior to a remembered preference. No explicit retrieval call does not rule out host-injected context.
- Limits: repetition was sparse and spread across conversations; the earlier AsterDesk tasks were agent-transferred while WorkBuddy received direct user messages. Whether either product aggregates these expressions or has a repetition threshold is unverified. These are possible explanations, not established causes. Explicitly saving/confirming a preference and then testing recall was not performed.
- Decision: preserve the current implementation. Revisit with natural repetition in real projects, inspecting actual preference creation/confirmation, availability and use before assigning a failure cause. Do not label either product's overall memory system as failed.

Evidence: AsterDesk sessions cb61fc2b-6e6d-4813-b691-98b66ccbaf3c, 97fc769c-2989-4b6b-bab9-9e4eccb92afc, a9fe8e3b-5127-4daf-a56b-5b5a2a42b723; user-supplied WorkBuddy exports 制作纸桥清单临时工具-37b7fc02.md, 松果字数统计工具开发-5c1ff365.md, 溪石去重小工具开发-4444e8f4.md. Results above are transcript/tool-output review, not additional reruns.