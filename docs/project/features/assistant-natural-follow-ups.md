# Natural follow-ups: first two A2 slices and acceptance guide

## Scope and entry

Open **Personal assistant** from the sidebar, then **Natural follow-ups** in the
chat's top-right toolbar (Simplified Chinese: **自然回访**). This is the native
primary assistant's panel, not a worker, plugin, phone or reminder editor.
Use a build of `feat/assistant-goal-feedback` containing this slice. Pushing a
branch does not update an older installed application. Packaged/live acceptance
is separate from source-level tests.

Default-off consent covers only subsequent trusted direct owner messages. The
Host recognizes a closed vocabulary of low-risk explicit plans; it does not run
a model, infer commitments, write memory or dispatch workers. A natural question
is one static message in the original chat, with no system/toast/chime or
external-channel notification. Ordinary conversation may independently use the
user's selected model; that is not a background follow-up request.

## Timing and persistence

- After a trusted input, leave the conversation quiet for ten minutes and let
  the normal assistant turn finish. A later idle poll processes the bounded
  batch in receipt order. **Refresh only reads; it does not force extraction.**
- Undated supported input such as `我准备整理书桌。` retains the original target
  of about thirty minutes after receipt and a two-hour same-day cutoff.
- `我明天准备整理书桌。`, `我准备明天整理书桌。` or
  `I plan to tidy my desk tomorrow.` uses the receipt's local calendar day to
  resolve tomorrow, then stores a target-date **18:00-21:00** window. Tomorrow
  is not recalculated when the panel opens, the app restarts or processing resumes.
- The panel shows the original quote, current target date, full window, stored
  zone and state. A correction changes the date, not the original quote. Old
  pre-upgrade same-day items keep their original window.
- Ordinary chat preserves the one waiting intention. New unprocessed input still
  blocks sending until reconciled. A new explicit supported plan replaces the
  old waiting plan; this is not an automatically accumulated task list.
- An exact unambiguous `改到明天。` / `改到后天。`, `取消了。` / `不做了。`, or
  `已经完成。` updates the sole waiting item after idle processing. Unsupported,
  quoted, third-person or unclear text does not guess a target. Complete/Cancel
  in the panel is immediate; it does not wait for a chat extraction interval.
- Max **one natural question per local day**, with at least **sixty minutes**
  since the previous question. This accounting persists across restart,
  disable/re-enable and deleting delivery/source history. The panel shows used
  quota and next allowed time; that is not a promise to deliver an expired item.
- Desktop must be online, awake and idle, within local 08:00-22:00. Ordinary
  reminders take priority. A stored-zone mismatch pauses delivery. Work after
  its cutoff is not chased on another day. `asked` is final for delivery even
  with no reply; restarting or deleting its chat message never rearms it.

## Concrete manual acceptance

Do not change your system clock or edit the real application database. Test
with a build containing this slice, not the old installed version. If already
asked today, complete the date/correction tests normally and use the next day
for actual delivery; enabling again deliberately does not reset the quota.

### 1. Default off and no historical scan

1. In the primary assistant chat, with natural follow-ups disabled, send
   `我明天准备整理书桌。`.
2. Open **自然回访**, enable it and refresh. No item should appear for that
   earlier message. Worker/tool/plugin copies do not qualify either.

### 2. Tomorrow plan survives ordinary chat and restart

1. After enabling, send a **new** direct message `我明天准备整理书桌。`.
2. Once the normal reply finishes, leave the chat quiet for at least ten minutes,
   then allow the regular poll (up to another thirty seconds while eligible).
   Open the panel or refresh it.
3. Verify **waiting**, original quote, tomorrow's concrete date, 18:00-21:00 and
   stored zone. For a receipt on January 1, 2027, the target is January 2, 2027.
4. Send `今天的天空是蓝色的。`. It must not remove or complete the pending plan.
   After another quiet processing interval, refresh: same original quote and date.
5. Restart normally. The same item, date/window and quota remain, with no extra
   question. Restart is not permission to rescan old input.

### 3. Explicit reschedule, completion and cancellation

1. With the sole item waiting, send `改到后天。`. After the quiet interval,
   refresh: the same item now targets the second calendar day after the correction's
   receipt date, still 18:00-21:00, with its original plan quote retained.
2. Send `他已经完成了。`. After processing, the pending item stays waiting.
3. Send `已经完成。`. After processing it is completed and cannot send later.
4. Submit `我准备明天读书。`, wait for detection, then `取消了。`. After
   processing it is cancelled. Refresh/restart must not revive it.
5. Repeat with a fresh plan and the panel's **Complete** / **Cancel** buttons.
   State changes immediately; old revisions are refreshed, never replayed.

### 4. The target-day question happens once

1. Submit a fresh supported tomorrow plan and verify the stored date/window.
   Do not complete/cancel it. Avoid another explicit plan that would replace it.
2. On that target date, keep Desktop awake/online from 18:00 to before 21:00,
   assistant idle, no unprocessed new input, no competing ordinary reminder.
3. Once eligible, one generic question appears in the original chat. The panel
   shows **asked**, no action buttons on that terminal item, and today's usage 1/1.
4. Do not reply. There must be no second question. Restart and delete the
   delivered chat question: it must not be regenerated.
5. Re-enable or submit another otherwise-due same-day plan: usage remains 1/1
   and there is no second natural question that day. Ordinary reminders remain
   unaffected. A waiting plan that expires while rate-limited is not caught up.

### 5. Revocation, exclusions and cutoff

1. Disable with an item waiting: no later question. Re-enable: disabled-period
   and pre-enable messages are not scanned.
2. Editing/deleting source history revokes consent; explicitly enable again for
   future input. A stale action or send cannot cross that revision boundary.
3. Wishes, hypothetical/quoted/code/log text, third-party intentions and sensitive
   health/money/work content must not create a plan. An unclear correction is not
   a semantic instruction to the follow-up engine.
4. Sleep/offline through 21:00 on the target date: no later catch-up. An undated
   item still expires after its original two-hour/same-day window.

## Automated checks without a live Desktop

Run from the task worktree. Set `TEMP` and `TMP` to a scratch directory. Host
integration requires a newly built explicit `ASTERDESK_HOST_BIN`, isolated data
and synthetic trusted receipts. It never attaches to a running user instance,
changes the system clock or calls a real provider/channel.

```powershell
pnpm build:js
node --import ./apps/desktop/test/helpers/test-env.mjs --test --test-concurrency=1 apps/desktop/test/assistant-natural-follow-ups.test.mjs apps/desktop/test/assistant-reminder-delivery.test.mjs apps/desktop/test/assistant-natural-follow-ups-browser.test.mjs
node scripts/e2e-natural-follow-ups.mjs
```

Main tests exercise the public native adapter/lifecycle and additive metadata;
renderer tests use the real panel/API entry and passive transcript receiver,
mocking only the external bridge. Host E2E exercises RPC, real persistence,
continuity, corrections and budget across restart. It changes receipt times only
in an isolated stopped fixture to avoid ten-/thirty-minute waits. Successful
real-clock delivery is explicitly skipped outside its valid daytime, never
reported as passing. Controlled Rust tests cover next-day delivery, calendar
boundaries, minimum gap, migration and atomic rollback without a production
clock override. Actual execution results are reported separately.

## Deliberate limits

One pending low-risk intention, not general NLP or a multi-item commitment list.
No arbitrary time expressions, autonomous task acceptance, profile inference,
interest engine, cloud execution, plugin provenance or shared-channel budget.
Queued messages that lose trusted human attestation remain excluded. `asked`
does not mean the owner completed the activity or read the question.
