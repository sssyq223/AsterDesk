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
let rows = [base], reads = 0, refreshes = 0, pending, missing = false, offline = false, conflict = false;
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
    if (pending) await pending;
    if (offline) throw Error("offline");
    return { ok: true, data: { policies } };
  }
  changes.push(input);
  if (pending) await pending;
  if (offline) throw Error("offline");
  if (conflict) view = { ...view, policyRevision: 11, timeZone: "Asia/Shanghai" };
  else view = { ...view, enabled: input.enabled, policyRevision: view.policyRevision + 1 };
  return { ok: true, data: { outcome: conflict ? "conflict" : "applied" } };
} };

function SnapshotPopover() {
  const source = useAssistantTaskSnapshot();
  return <AssistantReminderPopover enabled reminders={source.snapshot?.reminders ?? []}
    policySource={source.reminderPolicySource} onChanged={async () => source.refresh()} />;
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
  check(button("编辑").disabled && button("取消提醒").disabled && !button(revoke), "Lock scheduling while pending; no optimistic enable");
  await click(button("编辑"));
  check(changes.length === 1 && !document.querySelector("input"), "No overlapping edit");
  const start = changes[0];
  check(start.action === "setReminderSeriesPolicy" && start.id === base.id && start.revision === 7 && start.policyRevision === 0 &&
    start.enabled === true && start.timeZone === view.timeZone && start.requestId && Object.keys(start).length === 7, "Echo the displayed policy only");
  pending = undefined;
  await act(async () => release());
  check(refreshes === 1 && button(revoke), "Read back the authoritative policy after enable");
  await click(button(revoke));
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
  await act(async () => root.unmount());
}
run().then(() => { result.textContent = "passed"; }, error => { result.textContent = String(error); });
