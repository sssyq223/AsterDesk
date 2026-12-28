# Pi behavior audit: 0.85.1 to 1.10.0

Desktop baseline: v0.15.1 (Pi 0.85.1). Candidate base: 68f7ef314
(Pi 1.10.0). The runtime sources match ac911e373, the synthetic probe
baseline. No production transcripts or credentials are required.

## Observed differences and ownership

| Path | Evidence | Decision |
| --- | --- | --- |
| Text summary | The old agent-core harness compaction/utils.js emits assistant thinking. v0.15.1 used reduceSummaryInput only after exceeding budget. Current pi-runtime-messages.ts copied the old rendering, while 1.10 coding-agent core/compaction/utils.js omits thinking. | P1: omit structured thinking in text requests and their cost. Preserve visible text, tool arguments and existing tool output caps. |
| Same-model and switched-model replay | pi-ai transform-messages.js used to turn foreign readable thinking into plain text. 1.10 drops foreign thinking, while preserving same-model signed/redacted blocks. | Use the installed adapter. Test identity changes separately from reconstruction of retained reasoning for strict Completions relays (ADR 0256). |
| Checkpoint and cache | context-checkpoint-builder.ts harvests reasoning independently and can reuse an exact provider prefix. session-context.ts suppresses retained reasoning when the target opts out. | Preserve the signed prefix, persisted details and DeepSeek backfill. Never strip blocks globally or rewrite old summaries. |
| Message conversion | Seven of eight synthetic conversions matched. An active-turn checkpoint needs the local resume prompt. An array with a null block throws in upstream contentText. | Keep the active-turn and malformed-input adapters. |
| Compaction boundaries | For user, custom_message, assistant the local turn starts at 0 and upstream at 1. Both choose 1 for a branch_summary entry. | Preserve cut points, live token estimation, task retention and background installation. Compare separately before adoption. |
| Tool calls and provider events | Agent hooks use the patched 1.10 loop. Tool activation and hosted search rely on addedToolNames and hosted_search_update. | Retain patches and permission checks. Test cancellation, tool pairing and expert grant expiry before removing any patch. |
| Retry and continuation | provider-retry.ts handles idle timeouts and partial responses. Side requests must not advance primary provider state. | Keep product retry ownership. Compare first-byte, post-output and abort paths before delegating retries. |
| Session lifecycle and context edits | sidecar.ts owns desktop Agent instances and Rust persistence. native-pi-session.ts uses AgentSession with no default tools. 0.85.1 does not replay context_edit. | Preserve file leases, branch selection, rollback preflight, session isolation and single-writer ownership. |

## Acceptance

Compare the actual summary request, split-turn guard and rolling chunks with
and without a large synthetic thinking block. They must agree while the
original messages, tool pairing and caller-selected reasoning level survive.
Verify the same history through the Completions adapter after compaction.
Cache replay, provider retry, native session projection and historical fixtures
remain independent regression gates. This audit does not claim live provider
equivalence, measure summary quality, or authorize a storage migration.

## P3 review against Pi 1.10.0

Scope: the desktop runtime and child runs, based on main `c6a13b898`.
This review covers the P3.1–P3.7 changes through `3820c5a1c` and the
P3.8 overflow boundary. It does not change the dependency versions.

| Boundary | Upstream behavior used | Desktop responsibility retained |
| --- | --- | --- |
| Prompt and tools | Pi AI replays system updates, named section removals and tool declarations. | `agent-transcript.ts` derives instructions from live state and declarations from executable tools. Imported history cannot restore capabilities. |
| Active input | Pi Agent owns dispatch, queue preview, continuation and idle settlement. | `runtime.ts` matches receipts, retains cancelled input, handles explicit yield and keeps one durable turn. |
| Recovery | Pi renders ordered prompt sections and interprets the last message for continuation. | Temporary recovery instructions, Goal evidence, silent notices, manual retries and overflow cleanup are product policies. System updates must survive removal of a response. |
| Child runs | The same Agent and transcript projection prepare each turn. | Each child owns a separate tool array, permission scope, fallback order and completed tool work. |
| Provider errors | Pi emits assistant stop reasons and usage. | AsterDesk owns budgets, backoff, cancellation, partial output and the missing-receipt rule. Only explicit provider errors allow child fallback. |

### Remaining differences and upgrade checks

- Preserve patched tool activation and hosted search events until upstream
  contracts cover both. Do not replace the desktop session owner with a
  coding-agent session. Rust still owns persistence and rollback safety.
- Keep DeepSeek reasoning reconstruction, signed replay, asynchronous
  checkpoint scheduling, summary prompts and desktop token accounting.
  These paths are outside the P3 migration.
- On a Pi upgrade, repeat the live-section and steering tests, child
  fallback over loopback, the overflow and manual continuation tests,
  and the native downgrade preflight. Check both the wire request and
  the durable result before retiring a desktop adapter.
- The offline suites exercise fixtures and isolated Host data. They do not
  establish live provider equivalence or rendered Electron behavior.
