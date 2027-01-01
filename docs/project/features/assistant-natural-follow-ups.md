# Minimal natural follow-ups: feature and acceptance guide

## Scope

This is the first desktop vertical slice, not a general commitment engine.
It joins explicit opt-in, conservative intention detection, visible waiting
items, complete/cancel controls, a single same-chat question and durable terminal
state. No extra model is called and no operating-system or external-channel
notification is sent. The desktop process must remain online.

Use a build from `feat/assistant-goal-feedback` containing this slice. An older
installed application does not acquire the feature from a branch push.

## Desktop test entry

Open **Personal assistant** from the sidebar, then **Natural follow-ups** in
the chat's top-right toolbar (Simplified Chinese: **自然回访**). The panel is
scoped to the primary personal assistant, not the currently selected worker.
It displays enabled state, timing, original source text, item state and controls.
Refresh reads state only: it does not force extraction or advance the clock.

## Manual acceptance

Perform timed delivery tests between 08:00 and 22:00 in the desktop's local time
zone, leaving enough time before the end of that window. Do not change the
system clock or edit your real application database to accelerate a test.

### 1. Default off and no historical scan

1. With the feature off, type `我准备整理书桌。` in the primary assistant chat.
2. Open Natural follow-ups and enable it explicitly.
3. Refresh. The earlier message must not create an item.
4. A worker/tool/plugin-authored copy of that sentence must not become an item.

### 2. Detect, show and ask once

1. After enabling, type a new direct message: `我准备整理书桌。`
2. Let the assistant finish its ordinary reply, then leave the conversation quiet
   for at least ten minutes. Refresh the panel to inspect the waiting item.
3. Verify the source, state and due time. The normal target is about thirty
   minutes after the input was received, not thirty minutes after panel opening.
4. Keep the desktop awake and assistant idle. At the due time, one generic
   question appears in the original assistant transcript. No new model turn,
   worker or system alert is started by the follow-up itself.
5. Do not answer. It must not send a second question. Reopen the panel and check
   the terminal asked state; restarting must not create another copy.

### 3. Complete or cancel before delivery

1. Create another supported intention and wait for its waiting item.
2. Choose Complete. Its state becomes completed; the due time must pass without
   a question for that item.
3. Repeat with Cancel; the state becomes cancelled and it must not return after
   refresh or restart. These controls do not create reminder check-ins.

### 4. Revoke, correct and recover

1. With an item waiting, turn the session feature off. No later question is sent.
2. Re-enable. Messages from before re-enabling must not be scanned again.
3. With another item waiting, send a direct correction/cancellation. New input
   blocks stale delivery until processing; the earlier item must not be chased.
4. Editing/deleting the source history revokes consent. Reopening the panel shows
   that consent must be explicitly enabled again for future inputs.
5. Restart while an item is waiting. The same item and due time are retained;
   restarting never grants permission or starts a second timer for it.

### 5. Conservative exclusions and interaction with existing features

1. Wishes, hypotheticals, quotations, pasted code/logs, third-party intentions and
   sensitive health/income/job content must not create a follow-up item.
2. Continue using normal reminders and scheduled tasks. Their timings and
   permissions stay separate, and normal reminders take priority over a natural
   follow-up in the same delivery window.
3. No question is sent during an active assistant turn or outside the local
   daytime window. Do not expect next-day catch-up for expired intentions.

## Automated verification entry points

Run these from the task worktree with temporary directories in the session
scratch area. Host integration uses an explicit newly built
`ASTERDESK_HOST_BIN`, an isolated profile and synthetic receipts; it does not
connect to the owner's running instance or a paid provider.

```powershell
node --test --test-concurrency=1 apps/desktop/test/assistant-natural-follow-ups.test.mjs
node --import ./apps/desktop/test/helpers/test-env.mjs --test --test-concurrency=1 apps/desktop/test/assistant-reminder-delivery.test.mjs
node --import ./apps/desktop/test/helpers/test-env.mjs --test --test-concurrency=1 apps/desktop/test/assistant-natural-follow-ups-browser.test.mjs
node scripts/e2e-natural-follow-ups.mjs
```

The first command exercises the public Main adapter and lifecycle. The second
checks passive transcript delivery without notifications. The third uses the
real panel with only the external API bridge replaced. The fourth covers real
Host persistence and one-time delivery with isolated fixtures.
Controlled fixture receipt times avoid waiting thirty minutes; no production
clock override is exposed. Actual execution results are reported separately.

## Limits

- Supported explicit low-risk wording is intentionally narrow, not general NLP.
- Queued prompts that lose the trusted human-input attestation remain excluded.
- Only the primary native desktop assistant has management controls in this slice.
- `asked` ends delivery even when the user never replies; it is not evidence that
  the user completed the activity or even read the question.
- This does not add task review, profile inference, reminder recurrence, general
  commitments, arbitrary time expressions or background cloud execution.

The renderer delivery regression uses the production transcript receiver, including
active and retained sessions, duplicate events, and lookalike IDs. Natural
questions must update chat without invoking the toast/chime callback. Asked items
are terminal and expose no complete/cancel buttons; those actions apply only
while waiting.
