import { act } from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "../../../../packages/i18n/src/locales/en/index.ts";
import { IPC } from "@asterdesk/shared";
import { AssistantReminderPopover } from "../../src/components/AssistantReminderPopover";
import { useAssistantTaskSnapshot } from "../../src/lib/use-assistant-task-snapshot";

const result = document.getElementById("result");
const root = createRoot(document.getElementById("root"));
const check = (condition, message) => { if (!condition) throw Error(message); };
const button = label => [...document.querySelectorAll("button")].find(node => node.textContent === label);
const trigger = () => document.querySelector("[aria-haspopup=dialog]");
const dialog = () => document.querySelector("[role=dialog]");
const click = node => act(async () => {
  check(node, "Missing button: " + dialog()?.textContent);
  node.click();
});
const base = { id: "scheduled", text: "Walk".repeat(80), sourceSessionId: "assistant", dueAt: Date.now() + 3600000,
  state: "scheduled", revision: 7, recurrence: "daily" };
let view = { id: base.id, revision: 7, policyRevision: 0, enabled: false, timeZone: "America/Argentina/Buenos_Aires" };
let rows = [base], reads = 0, refreshes = 0, pending, pendingRead, missing = false, offline = false, conflict = false;
const changes = [];
const render = (props = {}) => act(async () => root.render(<AssistantReminderPopover enabled reminders={rows}
  onChanged={async () => { refreshes++; }} alwaysShowTrigger {...props} />));

// Only the preload boundary is simulated. Keep reads separate from ordinary scheduling and chat.
let notify;
window.piDesktop = { platform: "win32", on(channel, callback) {
  check(channel === IPC.event.assistantTasksChanged, "Unexpected subscription");
  notify = callback;
  return () => { notify = undefined; };
}, async invoke(channel, input) {
  if (channel === IPC.invoke.assistantSnapshot) {
    if (offline) throw Error("snapshot offline");
    return { ok: true, data: { available: true, reminders: [{ ...base }] } };
  }
  check(channel === IPC.invoke.assistantReminder, "Unexpected channel");
  if (input.action === "listReminderSeriesPolicies") {
    reads++;
    const policies = missing ? [] : [{ ...view }];
    if (pendingRead) await pendingRead;
    if (pending) await pending;
    if (offline) throw Error("offline");
    return { ok: true, data: { policies } };
  }
  if (input.action === "listReminderCheckIns") return { ok: true, data: { entries } };
  changes.push(input);
  if (input.action === "setReminderCheckIn" || input.action === "setReminderFollowUp") {
    const index = entries.findIndex(entry => entry.messageId === input.messageId);
    const entry = entries[index];
    check(input.expectedRevision === entry.revision, "Use the latest occurrence revision");
    const followUp = input.operation === "start" ? { status: "active", rounds: input.settings.rounds,
      nextAt: Date.now() + input.settings.firstMinutes * 60000, cutoffAt: Date.now() + input.settings.cutoffMinutes * 60000 }
      : input.operation === "mute" ? { ...entry.followUp, status: "muted" } : entry.followUp;
    entries[index] = { ...entry, followUp, checked: input.checked ?? false, skipped: input.operation === "skip", revision: entry.revision + 1 };
  }
  if (input.action !== "setReminderSeriesPolicy") return { ok: true, data: { entries } };
  if (pending) await pending;
  if (offline) throw Error("offline");
  if (conflict) view = { ...view, policyRevision: 11, timeZone: "Asia/Shanghai" };
  else view = { ...view, settings: input.settings ?? view.settings, enabled: input.enabled, policyRevision: view.policyRevision + 1 };
  return { ok: true, data: { outcome: conflict ? "conflict" : "applied" } };
} };

function SnapshotPopover() {
  const source = useAssistantTaskSnapshot();
  return <AssistantReminderPopover enabled reminders={source.snapshot?.reminders ?? []}
    policySource={source.reminderPolicySource} onChanged={async () => source.refresh()} />;
}

const entries = [];
const edit = (field, value) => act(async () => {
  const node = dialog().querySelector(field);
  check(node, "Missing field " + field);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value").set.call(node, value);
  node.dispatchEvent(new Event(node.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
});

async function goals() {
  await act(async () => root.render(null));
  const now = new Date(2026, 11, 31, 9).getTime();
  Date.now = () => now;
  const next = { ...base, seriesId: "one", dueAt: Date.UTC(2027, 0, 1, 9) };
  view = { ...view, enabled: false, timeZone: "Asia/Shanghai", settings: { rounds: 2, firstMinutes: 30, finalMinutes: 110, cutoffMinutes: 120 } };
  rows = [next, { ...next, seriesId: "two", id: "second", dueAt: next.dueAt + 3600000 },
    { ...next, sourceSessionId: "other-owner", id: "third", dueAt: next.dueAt + 7200000 }];
  rows.push({ ...next, id: "failed-predecessor", state: "failed", dueAt: now - 240000 });
  for (const [i, state] of ["done", "skip", "missing", "pending", "other", "foreign"].entries()) {
    const messageId = "assistant-reminder:" + state;
    rows.push({ ...next, id: state, messageId, state: "delivered", seriesId: state === "other" ? "two" : "one",
      sourceSessionId: state === "foreign" ? "other-owner" : next.sourceSessionId,
      deliveredAt: now - 10000 + i, dueAt: now - 12000 + i });
    if (state !== "missing") entries.push({ messageId, configurable: true, text: next.text, revision: 4,
      checked: state === "done" || state === "other" || state === "foreign", skipped: state === "skip" });
  }
  await render();
  await click(trigger());
  const g = en.reminderGoal;
  await click(button(g.title));
  dialog().style.width = "266px";
  const cards = () => [...dialog().querySelectorAll("article")];
  check(cards().length === 3, "Group by owner and series, never by name");
  const stats = (done, skipped, pending) => i18n.t("reminderGoal.stats", { done, skipped, pending });
  check(cards()[0].textContent.includes(stats(1, 1, 1)) && cards()[1].textContent.includes(stats(1, 0, 0)) && cards()[2].textContent.includes(stats(1, 0, 0)), "Count retained feedback separately for each owner and series");
  check(cards()[0].textContent.includes(g.pending) && cards()[0].textContent.includes(new Date(next.dueAt).toLocaleString()), "Show this occurrence and next schedule");
  check(!/[一-龥]/.test(dialog().textContent), "Goal controls use the active locale");
  const { ask, confirm, revoke } = en.reminderSeries;
  await click(button(ask));
  const review = () => dialog().querySelector(".assistant-follow-up-review");
  const field = name => '[name="' + name + '"]';
  check(review().textContent.includes("17:30") && review().textContent.includes("18:50") && review().textContent.includes("19:00") && review().textContent.includes(view.timeZone), "Series preview uses scheduled delivery in policy zone");
  await edit(field("firstMinutes"), "109");
  check(button(confirm).disabled, "Rounds must be at least five minutes apart");
  await edit(field("rounds"), "1");
  await edit(field("firstMinutes"), "15");
  await edit(field("cutoffMinutes"), "420");
  check(button(confirm).disabled && review().textContent.includes(g.midnight), "Reject exact midnight");
  await edit(field("cutoffMinutes"), "45");
  check(!review().querySelector(field("finalMinutes")) && review().textContent.includes("17:15") && review().textContent.includes("17:45"), "One round has one preview");
  const body = dialog().querySelector(".assistant-reminder-popover-body");
  check(body.scrollWidth <= body.clientWidth && button(confirm).offsetHeight > 0, "Narrow goal editor stays usable");
  await click(button(confirm));
  const first = changes.at(-1);
  check(first.enabled && first.settings.rounds === 1 && first.settings.firstMinutes === 15 && first.settings.finalMinutes === 15 && first.settings.cutoffMinutes === 45, "One round canonical settings");
  await click(button(g.change));
  check(review().textContent.includes(g.replace) && button(g.save).disabled, "Disclose replacement and reject no-op");
  await edit(field("firstMinutes"), "10");
  const beforeReplace = changes.length;
  let releaseWrite, releaseRead;
  pending = new Promise(resolve => { releaseWrite = resolve; });
  const save = button(g.save);
  await act(async () => { save.click(); save.click(); });
  check(changes.length === beforeReplace + 1 && button(g.edit).disabled && button(g.stop).disabled && !review(), "Replacement locks schedule actions and ignores duplicate confirmation");
  pending = undefined;
  pendingRead = new Promise(resolve => { releaseRead = resolve; });
  await act(async () => releaseWrite());
  check(!review() && !button(g.change) && button(en.reminderSeries.loading)?.disabled, "A write reply cannot authorize more settings before authoritative readback");
  pendingRead = undefined;
  await act(async () => releaseRead());
  check(changes.at(-1).enabled && changes.at(-1).settings.firstMinutes === 10 && changes.at(-1).policyRevision === first.policyRevision + 1 && button(g.change), "Replace in place after readback");
  await click(button(g.change));
  await edit(field("firstMinutes"), "15");
  pendingRead = new Promise(resolve => { releaseRead = resolve; });
  await render({ reminders: [...rows] });
  check(!review() && !button(g.change), "Schedule refresh discards an unsaved replacement");
  pendingRead = undefined;
  view = { ...view, policyRevision: view.policyRevision + 1, settings: { rounds: 1, firstMinutes: 20, finalMinutes: 20, cutoffMinutes: 50 } };
  await render({ reminders: [...rows] });
  await click(button(g.change));
  check(review().querySelector(field("firstMinutes")).value === "20", "Reopened replacement uses the fresh host settings");
  await act(async () => releaseRead());
  check(review()?.querySelector(field("firstMinutes")).value === "20" && changes.length === beforeReplace + 1, "Late readback cannot restore stale settings or write automatically");
  await click(button(en.common.cancel));
  check(document.activeElement === button(g.change), "Cancel replacement restores keyboard focus");
  const beforeStop = changes.length;
  await click(button(revoke));
  check(changes.length === beforeStop && button(en.reminderSeries.confirmStop), "Require separate follow-up stop confirmation");
  await click(button(en.reminderSeries.confirmStop));
  check(changes.at(-1).enabled === false && !("settings" in changes.at(-1)), "Revoke omits settings, retains schedule");
  await click(button(g.edit));
  const due = "2027-01-02T11:34:56";
  await edit('[type="datetime-local"]', due);
  check(body.scrollWidth <= body.clientWidth, "Narrow schedule editor stays usable");
  await click(button(en.reminderEditor.save));
  check(changes.at(-1).action === "update" && changes.at(-1).id === next.id && changes.at(-1).dueAt === new Date(due).toISOString(), "Edit the scheduled successor");
  const count = changes.length;
  await click(button(g.stop));
  check(changes.length === count && dialog().textContent.includes(g.warning), "Require explicit cancellation");
  await click(button(en.common.cancel));
  check(document.activeElement === button(g.stop) && changes.length === count, "Cancel restores focus without writes");
  await click(button(g.stop));
  await click(button(g.confirm));
  check(changes.at(-1).action === "cancel" && changes.at(-1).id === next.id && changes.at(-1).revision === 7, "Stop entire schedule with existing revisioned command");
  await click(button(en.reminderFollowUp.ask));
  check(review().textContent.includes("09:30") && review().textContent.includes("10:50") && review().textContent.includes("11:00"), "One-off preview uses now, not schedule");
  await edit(field("firstMinutes"), "10.5");
  check(button(en.reminderFollowUp.start).disabled, "Reject fractional minutes");
  await edit(field("firstMinutes"), "4");
  check(button(en.reminderFollowUp.start).disabled, "Too early");
  await edit(field("firstMinutes"), "10");
  await edit(field("finalMinutes"), "20");
  await edit(field("cutoffMinutes"), "721");
  check(button(en.reminderFollowUp.start).disabled, "Reject more than twelve hours");
  await edit(field("cutoffMinutes"), "24");
  check(button(en.reminderFollowUp.start).disabled, "Require a five-minute buffer before cutoff");
  await edit(field("cutoffMinutes"), "25");
  await click(button(en.reminderFollowUp.start));
  const manual = changes.at(-1);
  check(manual.operation === "start" && manual.messageId === "assistant-reminder:pending" && manual.expectedRevision === 4 && manual.settings.rounds === 2 && manual.settings.firstMinutes === 10 && manual.settings.finalMinutes === 20 && manual.settings.cutoffMinutes === 25, "Manual custom follow-up uses current delivery only");
  await click(button(en.reminderFollowUp.defer));
  check(changes.at(-1).operation === "snooze" && !("settings" in changes.at(-1)), "Defer does not carry settings");
  await click(button(en.reminderFollowUp.stop));
  check(changes.at(-1).operation === "mute" && !("settings" in changes.at(-1)), "Mute only this occurrence");
  await click(button(en.reminderFollowUp.skipOccurrence));
  check(cards()[0].textContent.includes(stats(1, 2, 0)), "Confirmed skip updates retained counts");
  await click(button(en.reminderEditor.checkIn));
  check(cards()[0].textContent.includes(stats(2, 1, 0)) && cards()[1].textContent.includes(stats(1, 0, 0)), "Late check-in corrects only its own goal");
  const beforeUnavailable = changes.length;
  const valid = view.settings;
  view = { ...view, settings: { ...valid, rounds: 2, finalMinutes: valid.firstMinutes } };
  await render({ reminders: [...rows] });
  check(button(ask)?.disabled && !review(), "Malformed configurable settings cannot authorize changes");
  view = { ...view, settings: valid, timeZone: "invalid/desktop-zone" };
  await render({ reminders: [...rows] });
  await click(button(ask));
  check(button(confirm).disabled && review().textContent.includes(en.reminderSeries.unavailable), "Invalid desktop timezone blocks confirmation instead of falling back to the browser zone");
  await click(button(en.common.cancel));
  check(changes.length === beforeUnavailable, "Unavailable settings paths never submit");
  view = { ...view, timeZone: "Asia/Shanghai" };
  delete view.settings;
  await render({ reminders: [...rows] });
  await click(button(ask));
  check(!review() && !dialog().querySelector('[name="rounds"]') && dialog().textContent.includes("110"), "An older host exposes fixed timing without configurable fields");
  await click(button(confirm));
  check(changes.length === beforeUnavailable + 1 && !("settings" in changes.at(-1)), "Legacy confirmation preserves the original command shape");
}

async function run() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  await render();
  check(!reads, "Closed popover must not read policies");
  await click(trigger());
  check(reads === 1, "Opening the recurring row must fetch a separate policy snapshot");
  const { ask, confirm, revoke, unavailable, conflict: changed, failed, reset } = en.reminderSeries;
  await click(button(ask));
  for (const term of ["each future", "assistant chat", "30", "110", "120", "midnight", view.timeZone, reset]) {
    check(dialog().textContent.includes(term), "Missing confirmation detail: " + term);
  }
  dialog().style.width = "266px";
  const body = dialog().querySelector(".assistant-reminder-popover-body");
  check(body.scrollWidth <= body.clientWidth && button(confirm).offsetHeight > 0, "Controls must wrap at narrow widths");
  await click(button(en.common.cancel));
  check(!button(confirm) && !changes.length && document.activeElement === button(ask), "Cancel discards consent and restores focus");
  await click(button(ask));
  await click(trigger());
  await click(trigger());
  check(!button(confirm) && !changes.length, "Reopening must not preserve consent");
  await click(button(ask));
  await render({ reminders: [{ ...base }] });
  check(!button(confirm), "New snapshot must discard confirmation even at the same revision");
  await click(button(ask));
  let release;
  pending = new Promise(resolve => { release = resolve; });
  await click(button(confirm));
  check(button(en.reminderEditor.edit).disabled && button(en.reminderEditor.cancelReminder).disabled && !button(revoke), "Lock scheduling while pending; no optimistic enable");
  await click(button(en.reminderEditor.edit));
  check(changes.length === 1 && !document.querySelector("input"), "No overlapping edit");
  const start = changes[0];
  check(start.action === "setReminderSeriesPolicy" && start.id === base.id && start.revision === 7 && start.policyRevision === 0 &&
    start.enabled === true && start.timeZone === view.timeZone && start.requestId && Object.keys(start).length === 7, "Echo the displayed policy only");
  pending = undefined;
  await act(async () => release());
  check(refreshes === 1 && button(revoke), "Read back the authoritative policy after enable");
  await click(button(revoke));
  check(changes.length === 1 && dialog().textContent.includes(en.reminderSeries.stopBody), "Stopping follow-ups requires confirmation, not schedule cancellation");
  await click(button(en.common.cancel));
  check(changes.length === 1 && document.activeElement === button(revoke), "Cancel stop restores focus without writing");
  await click(button(revoke));
  await render({ reminders: [{ ...base }] });
  check(!button(en.reminderSeries.confirmStop) && changes.length === 1, "A refreshed snapshot invalidates stop confirmation");
  await click(button(revoke));
  const stop = button(en.reminderSeries.confirmStop);
  await act(async () => { stop.click(); stop.click(); });
  check(changes.length === 2 && changes[1].enabled === false && changes[1].action === start.action && changes[1].policyRevision === 1 &&
    changes[1].requestId !== start.requestId && button(ask), "Revoke without cancelling the reminder");
  conflict = true;
  await click(button(ask));
  await click(button(confirm));
  conflict = false;
  check(changes.length === 3 && refreshes === 3 && dialog().textContent.includes(changed) && !button(confirm), "Conflict reloads, never retries");
  await click(button(ask));
  check(dialog().textContent.includes("Asia/Shanghai"), "Confirm again in the newly displayed zone");
  offline = true;
  await click(button(confirm));
  check(changes[3].policyRevision === 11 && changes[3].timeZone === "Asia/Shanghai" && dialog().textContent.includes(failed), "Lost reply is visible");
  check(button(ask)?.disabled && dialog().textContent.includes(unavailable), "Failed reads must drop the snapshot");
  offline = false;
  await click(button(en.common.retry));
  check(changes.length === 4 && !button(ask).disabled && !button(confirm), "Retry reads only");
  await click(button(ask));
  await render({ policySource: null });
  check(button(ask)?.disabled && !button(confirm), "An unavailable assistant snapshot cannot authorize changes");
  missing = true;
  await render();
  check(button(ask)?.disabled, "An omitted policy is not a disabled policy with revision zero");
  missing = false;
  await render({ reminders: [{ ...base, revision: 8 }] });
  check(button(ask)?.disabled, "A stale reminder revision must not enable consent");
  pending = new Promise(resolve => { release = resolve; });
  await render({ reminders: [{ ...base }] });
  check(button(en.reminderSeries.loading)?.disabled, "A pending read grants no authority");
  pending = undefined;
  missing = true;
  await render({ reminders: [{ ...base, sourceSessionId: "other" }] });
  await act(async () => release());
  check(button(ask)?.disabled && changes.length === 4, "Ignore late snapshots after owner changes");
  const before = reads;
  rows = [{ ...base, recurrence: undefined }, { ...base, id: "report", reportTarget: {} }, { ...base, id: "failed", state: "failed" }];
  await render();
  await render({ reminders: [base], enabled: false });
  check(reads === before && !button(ask), "No reads or controls for ineligible rows or disabled assistant");
  missing = false;
  await act(async () => root.render(<SnapshotPopover />));
  await click(trigger());
  await click(button(ask));
  offline = true;
  await act(async () => notify());
  check(button(ask)?.disabled && !button(confirm), "Failed refresh must disable even cached rows");
  offline = false;
  await click(button(en.common.retry));
  check(button(ask) && !button(ask).disabled && !button(confirm) && changes.length === 4, "Fresh snapshot restores eligibility, not consent");
  await goals();
  await act(async () => root.unmount());
}
run().then(() => { result.textContent = "passed"; }, error => { result.textContent = String(error); });
