import { act } from "react";
import "../../src/styles/tokens.css";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "../../../../packages/i18n/src/locales/en/index.ts";
import { IPC } from "@asterdesk/shared";
import { AssistantReminderPopover } from "../../src/components/AssistantReminderPopover";
import { AssistantReminderBubbleActions } from "../../src/features/chat/transcript/AssistantBubbleExtras";

const result = document.getElementById("result");
const root = createRoot(document.getElementById("root"));
const check = (condition, message) => { if (!condition) throw Error(message); };
const now = new Date(2026, 11, 31, 9).getTime();
Date.now = () => now;
const messageId = "assistant-reminder:skip";
const text = "Water".repeat(80);
const base = { messageId, text, checked: false, skipped: false, revision: 0, checkedAt: 0 };
const active = { status: "active", sent: 1, nextAt: now + 1800000, cutoffAt: now + 7200000 };
const scheduled = { id: "skip", messageId, text, state: "delivered", dueAt: now - 1000, revision: 1, createdAt: now - 2000, updatedAt: now, failures: 0, sourceSessionId: "assistant" };
const writes = [], listeners = new Set();
let current = { ...base }, pending, fail = false, offline = false, conflict = false;
window.piDesktop = { platform: "win32", on(channel, callback) {
  check(channel === IPC.event.assistantTasksChanged, "Unexpected subscription");
  listeners.add(callback);
  return () => listeners.delete(callback);
}, async invoke(channel, input) {
  check(channel === IPC.invoke.assistantReminder, "Unexpected channel " + channel);
  if (input.action === "listReminderSeriesPolicies") return { ok: true, data: { policies: [] } };
  if (offline) throw Error("offline");
  if (input.action !== "listReminderCheckIns") {
    writes.push(structuredClone(input));
    if (pending) await pending;
    if (fail) throw Error("write failed");
    if (conflict) current = { ...current, revision: current.revision + 1, checked: true };
    else {
      check(input.expectedRevision === current.revision, "Expected current revision");
      if (input.operation === "skip") current = { ...current, skipped: true, revision: current.revision + 1 };
      else if (input.action === "setReminderCheckIn") current = { ...current, checked: input.checked, skipped: false, revision: current.revision + 1 };
      else throw Error("Unexpected mutation " + input.action);
    }
  }
  return { ok: true, data: { entries: [current, { ...base, messageId: "assistant-reminder:previous", checked: true, revision: 1 }], outcome: conflict ? "conflict" : "applied" } };
} };
const tick = () => act(async () => {});
const refresh = () => act(async () => { for (const notify of listeners) notify(); });
const groups = () => [...document.querySelectorAll(".assistant-reminder-bubble-actions,.assistant-reminder-popover-item-actions")];
const button = (group, label) => [...group.querySelectorAll("button")].find(node => node.textContent === label);
const click = node => act(async () => { check(node, "Missing control"); node.click(); });
const render = async (id = messageId, contentText = text) => {
  await act(async () => root.render(<>
    <AssistantReminderBubbleActions messageId={id} content={"提醒：" + contentText + "\n\n原定时间：09:00"} />
    <AssistantReminderPopover enabled reminders={[scheduled]} alwaysShowTrigger onChanged={async () => {}} />
  </>));
  if (!document.querySelector("[role=dialog]")) await click(document.querySelector("[aria-haspopup=dialog]"));
  await tick();
};
const ordinarySnooze = group => group.classList.contains("assistant-reminder-bubble-actions")
  ? "延后 10 分钟" : i18n.t("reminderEditor.snooze", { minutes: 10 });
const noFollowUp = group => ![en.reminderFollowUp.ask, en.reminderFollowUp.defer, en.reminderFollowUp.stop, en.reminderFollowUp.skipOccurrence]
  .some(label => button(group, label));
const checkedButton = group => group.querySelector("[aria-pressed]");
async function run() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  await render();
  check(groups().length === 2, "Both delivered reminder surfaces must be mounted");
  await click(button(groups()[0], en.reminderFollowUp.ask));
  check(button(groups()[0], en.reminderFollowUp.start) && button(groups()[0], en.reminderFollowUp.skipOccurrence), "Skip is reachable while reviewing follow-up confirmation");
  await click(button(groups()[0], en.reminderFollowUp.cancel));
  check(writes.length === 0, "Opening and cancelling confirmation makes no mutation");
  for (const policy of [undefined, active, { ...active, status: "muted" }, { ...active, status: "finished" }, { ...active, cutoffAt: now - 1 }]) {
    current = { ...base, followUp: policy }; await refresh();
    for (const group of groups()) check(button(group, en.reminderFollowUp.skipOccurrence), "Skip remains available without active follow-ups");
  }
  current = { ...base, followUp: active }; await refresh();
  await render("assistant-followup:1:skip");
  check(button(groups()[0], en.reminderFollowUp.skipOccurrence), "Delivered follow-up aliases the original occurrence");
  const skip = button(groups()[0], en.reminderFollowUp.skipOccurrence);
  // Text-input focus establishes the browser keyboard-visible focus modality.
  const focusProbe = document.createElement("input");
  document.body.append(focusProbe);
  for (const group of groups()) {
    focusProbe.focus();
    const control = button(group, en.reminderFollowUp.skipOccurrence); control.focus();
    check(document.activeElement === control && getComputedStyle(control).outlineStyle !== "none", "Skip supports visible keyboard focus on both surfaces");
  }
  focusProbe.remove();
  let release;
  pending = new Promise(resolve => { release = resolve; });
  const before = writes.length;
  await click(skip);
  for (const group of groups()) {
    check(button(group, en.reminderFollowUp.skipOccurrence)?.disabled && checkedButton(group)?.disabled, "Pending skip locks both surfaces");
    check(!group.textContent.includes(en.reminderFollowUp.skippedOccurrence), "No optimistic skipped status");
  }
  await click(button(groups()[1], en.reminderFollowUp.skipOccurrence));
  check(writes.length === before + 1, "No duplicate skip from another surface");
  const command = writes.at(-1);
  check(command.action === "setReminderFollowUp" && command.operation === "skip" && command.messageId === messageId &&
    command.expectedRevision === 0 && command.requestId && Object.keys(command).length === 5, "Skip uses existing revisioned command without a client clock");
  pending = undefined;
  await act(async () => release());
  for (const group of groups()) {
    check(group.querySelector('[role=status]')?.textContent === en.reminderFollowUp.skippedOccurrence && noFollowUp(group), "Confirmed skip replaces all follow-up actions");
    check(checkedButton(group).getAttribute("aria-pressed") === "false" && !checkedButton(group).disabled, "Skipping is not a check-in; manual correction remains available");
    check(!group.textContent.includes(ordinarySnooze(group)), "Skipped occurrences cannot create ordinary snoozes");
  }
  await click(checkedButton(groups()[1]));
  check(writes.at(-1).checked === true && writes.at(-1).expectedRevision === 1, "Manual check-in corrects skip with its new revision");
  for (const group of groups()) check(checkedButton(group).getAttribute("aria-pressed") === "true" && group.textContent.includes("2") && !group.textContent.includes(en.reminderFollowUp.skippedOccurrence), "Corrected check-in counts once and clears skipped status on both surfaces");
  await render();
  current = { ...base, skipped: true, revision: 3 }; await refresh();
  for (const group of groups()) check(group.textContent.includes(en.reminderFollowUp.skippedOccurrence) && noFollowUp(group) && !group.textContent.includes(ordinarySnooze(group)), "Remote skip refreshes both surfaces even without follow-up policy");
  await act(async () => root.render(null));
  await render();
  for (const group of groups()) check(group.textContent.includes(en.reminderFollowUp.skippedOccurrence), "Remount reads persisted skip rather than a local mark");
  current = { ...base, revision: 4 }; await refresh();
  fail = true;
  await click(button(groups()[0], en.reminderFollowUp.skipOccurrence));
  for (const group of groups()) check(group.querySelector('[role=alert]') && button(group, en.reminderFollowUp.skipOccurrence) && !group.textContent.includes(en.reminderFollowUp.skippedOccurrence), "Failed skip is visible and retryable without fake success");
  fail = false; conflict = true;
  await click(button(groups()[1], en.reminderFollowUp.skipOccurrence));
  for (const group of groups()) check(checkedButton(group).getAttribute("aria-pressed") === "true" && !group.textContent.includes(en.reminderFollowUp.skippedOccurrence), "Concurrent check-in wins without an automatic skip retry");
  conflict = false;
  current = { ...base, revision: 6 }; await refresh();
  offline = true; await refresh();
  for (const group of groups()) check(!button(group, en.reminderFollowUp.skipOccurrence) && checkedButton(group).textContent === en.reminderFeedback.retry, "Unavailable source never permits a skip");
  const writesBeforeRefresh = writes.length;
  offline = false; await click(checkedButton(groups()[1]));
  check(writes.length === writesBeforeRefresh && button(groups()[0], en.reminderFollowUp.skipOccurrence), "Read retry restores eligibility without resending skip");
  current = { ...base, revision: 6 }; delete current.skipped; await refresh();
  for (const group of groups()) {
    check(!button(group, en.reminderFollowUp.skipOccurrence), "Older Host snapshots hide unsupported skip");
    check(button(group, en.reminderFollowUp.ask) && checkedButton(group) && group.textContent.includes(ordinarySnooze(group)), "Older Host snapshots retain follow-ups, check-in and ordinary snooze");
  }
  current = { ...current, followUp: active }; await refresh();
  for (const group of groups()) check(!button(group, en.reminderFollowUp.skipOccurrence) && button(group, en.reminderFollowUp.defer) && button(group, en.reminderFollowUp.stop), "Older active policies retain defer and mute without skip");
  current = { ...base, revision: 6 }; await refresh();
  for (const [id, content] of [[messageId, "Other"], ["legacy", text], ["assistant-followup:2:skip", text], ["assistant-followup:3:skip", text]]) {
    await render(id, content);
    check(!button(groups()[0], en.reminderFollowUp.skipOccurrence), "Legacy, mismatched and undelivered aliases cannot skip");
  }
  await render();
  await act(async () => {
    i18n.addResource("en", "translation", "reminderFollowUp.skipOccurrence", "DiesesVorkommnisÜberspringen".repeat(4));
    await i18n.changeLanguage("en");
  });
  for (const group of groups()) check(button(group, "DiesesVorkommnisÜberspringen".repeat(4)), "Long translated label is actually rendered");
  for (const width of [320, 266]) {
    document.getElementById("root").style.width = width + "px";
    const dialog = document.querySelector("[role=dialog]"); dialog.style.width = width + "px";
    for (const group of groups()) {
      check(group.scrollWidth <= group.clientWidth, "Long action labels must wrap at " + width + "px");
      for (const control of group.querySelectorAll("button")) {
        check(control.getBoundingClientRect().width <= group.clientWidth, "Controls remain reachable at narrow widths");
        check(control.scrollHeight <= control.clientHeight, "Wrapped labels are not vertically clipped");
      }
    }
  }
  await act(async () => root.unmount());
}
run().then(() => { result.textContent = "passed"; }, error => { result.textContent = String(error); });
