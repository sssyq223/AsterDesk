# ADR: Assistant feedback is not acceptance, and clarification precedes escalation

- Status: Accepted
- Related: [Assistant local questions](assistant-asktool-local-interaction.md),
  [Verified pause outcomes](verified-collaboration-pause-outcomes.md)

## Context

A real delegated visual task returned technical questions. The receipt displayed
completed because its execution turn ended, although the requested outcome had
not been reviewed. The assistant forwarded unfamiliar alternatives without
checking their meaning, evidence or delivery consequences. Pending multi-question
answers were also lost when the composer unmounted on a session switch.

## Decision

1. Receipt display maps transport `completed` to presentation-only `returned`
   (Feedback received), with a neutral message icon. An exact verified paused
   outcome still displays paused. No acceptance is inferred from prose, another
   receipt, or a later response. The protocol currently exposes no reliable
   historical work-receipt-to-business-acceptance link; this UI does not invent
   one or synthesize a waiting-user status from an unrelated question.
2. Desktop pending questions own renderer-memory drafts for their live request
   lifetime, independent of component mount. Identity is fenced by session,
   request object/generation, tool call and question shape. Preserve selections,
   custom text, skips, question position and candidate position; successful
   resolution/removal/replacement/session deletion clears drafts even when no
   card is mounted. Failed transport retains answers and allows retry; a late
   success cannot remove a replacement. Standalone and read-only history cards
   keep local state. Nothing is persisted across application restart.
3. The coordinator must understand a worker's claim before escalating it. Ask
   the worker for evidence, known facts versus assumptions, missing checks,
   delivery impact and a recommendation when any of these are unclear. Limit
   clarification to two focused attempts per issue, then disclose remaining
   uncertainty. Do not mistake multiple legitimate alternatives for conflicting
   versions, claim exhaustive investigation without evidence, or hide scope
   reduction behind technical labels. Users decide meaningful preferences,
   authorization, risk, cost or scope; they do not interpret internal formats
   merely because the assistant has not understood the report. Existing managed
   coordination and permission boundaries remain authoritative.
4. Visual acceptance requires a capable independent reviewer actually opening
   the agreed images, with coverage and unresolved findings. Tests and an
   executor's self-report are not that review. Missing visual coverage stays an
   unmet criterion. Clarification and review are prompt contracts, not a claim
   that model compliance is mechanically guaranteed.

## Interruption boundary and limitations

A collaboration receipt remains bound to its original execution turn. Startup
recovery may mark it interrupted, while ordinary user continuation creates new
turns without that provenance. Those later results are not automatically sent
back to the source assistant. On a user-reported takeover/completion, reconcile
bounded current evidence and remaining acceptance criteria; do not replay work
or attach the latest arbitrary assistant response to the old receipt.

The follow-up [restart and manual hand-back contract](collaboration-restart-interruption-notifications.md)
adds durable interruption callbacks and explicit user-confirmed report hand-back.
It validates exact receipt/source/worker/turn ownership, current permissions and
grant activity, preserves original interrupted history and records separate
idempotent lineage. Ordinary continuation never automatically inherits provenance.
No real session records are rewritten for these repairs.

## Verification

- `asktool-draft-lifecycle.test.mjs`: production request lifecycle plus actual
  React/Chromium A-to-B-to-A unmount/remount, identity isolation and cleanup.
- `assistant-work-links.test.mjs`, `assistant-work-links-rendering.test.mjs`:
  exact receipts, neutral returned state, all locale labels, polling and icons.
- `assistant-prompt.test.ts`: static contract regression only; not proof of live
  reasoning, independent review or physical power-loss recovery.
- Installed-app and live-model scenarios remain explicit manual acceptance.

## In-turn user guidance visibility

Real user steering is durable user input, not hidden collaboration metadata.
The assistant projection preserves these messages (including attachment-only
input), renders them through the existing MessageRow user branch, and stretches
the nested user lane to preserve right alignment. Session-message callbacks and
raw tools/thinking remain hidden. Turn IDs, ordering, clocks, queue behavior and
persistence are unchanged; no profile rewrite is needed to restore old messages.
The isolated coordination browser fixture covers active, settled and reconstructed
history, user-role routing and lane alignment, with MessageRow as a boundary stub;
it is not installed-app visual acceptance.
