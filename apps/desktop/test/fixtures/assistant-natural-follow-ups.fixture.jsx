import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "../../../../packages/i18n/src/index.ts";
import { IPC } from "../../../../packages/shared/src/protocol.ts";
import { AssistantNaturalFollowUps } from "../../src/components/AssistantNaturalFollowUps.tsx";
import "../../src/styles/tokens.css";
import "../../src/components/assistant-top-right-bar.css";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const checks = [], calls = [];
const check = (condition, message) => checks.push({ pass: Boolean(condition), message });
const root = createRoot(document.getElementById("root"));
const tick = async () => { await act(async () => {}); };
const buttons = () => [...document.querySelectorAll("button")];
const button = label => buttons().find(node => node.textContent.trim() === label);
const trigger = () => document.querySelector("button[aria-haspopup=dialog]");
const dialog = () => document.querySelector("[role=dialog]");
// The inline bundle lives in body too; assertions must inspect rendered UI only.
const panelText = () => dialog()?.textContent ?? "";
const click = async node => { if (!node) throw Error("Missing control"); flushSync(() => node.click()); await tick(); };
const key = (value, shiftKey = false) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true }));
const clone = value => structuredClone(value);
const now = new Date("2027-01-01T10:00:00").getTime();
const item = (id, status = "waiting") => ({ id, sourceSeq: 10, quote: "我准备整理书桌。", summary: "整理书桌", status, revision: 4, createdAt: now, dueAt: now + 1800000 });
let state = { sessionId: "assistant", enabled: false, revision: 2, nextCheckAt: null, items: [] };
let deferNext = false, release, failAction;
window.piDesktop = { platform: "win32", async invoke(channel, input) {
  if (channel !== IPC.invoke.assistantNaturalFollowUp) throw Error("Unexpected IPC " + channel);
  calls.push(clone(input));
  if (deferNext) {
    deferNext = false;
    return new Promise(resolve => { release = resolve; });
  }
  if (failAction === input.action) {
    failAction = undefined;
    return { ok: false, error: { code: "CONFLICT", message: "private fixture failure" } };
  }
  if (input.action === "setEnabled") {
    if (input.expectedRevision !== state.revision) throw Error("Consent revision missing");
    state.enabled = input.enabled; state.revision++;
    state.nextCheckAt = input.enabled ? now + 600000 : null;
  } else if (input.action === "complete" || input.action === "cancel") {
    const row = state.items.find(row => row.id === input.id);
    if (input.expectedRevision !== row.revision) throw Error("Item revision missing");
    row.status = input.action === "complete" ? "completed" : "cancelled"; row.revision++;
  } else if (input.action !== "snapshot") throw Error("Unexpected action");
  return { ok: true, data: clone(state) };
} };
const render = async (sessionId = "assistant") => {
  flushSync(() => root.render(<AssistantNaturalFollowUps sessionId={sessionId} />));
  await tick();
};

(async () => {
  await i18next.use(initReactI18next).init({ lng: "en", fallbackLng: "en", initImmediate: false,
    resources: Object.fromEntries(Object.entries(catalogs).map(([locale, catalog]) => [locale, { translation: catalog }])) });
  await render();
  check(trigger().getAttribute("aria-label") === "Natural follow-ups", "translated toolbar entry has a dialog label");
  check(calls.length === 0, "closed panel makes no API calls");
  deferNext = true;
  trigger().focus(); await click(trigger());
  check(dialog() && document.activeElement === dialog(), "opening focuses the shared dialog");
  check(panelText().includes("Refreshing…"), "loading state is announced");
  check(!button("Enable natural follow-ups"), "no mutation is offered before consent loads");
  if (typeof release !== "function") throw Error("No preload request: api.assistantNaturalFollowUp and its IPC entry must be implemented before this browser test");
  await act(async () => { release({ ok: true, data: clone(state) }); });
  check(panelText().includes("Off for this session"), "consent is visibly off by default");
  check(panelText().includes("10 quiet minutes") && panelText().includes("30 minutes") && panelText().includes("08:00") && panelText().includes("Never calls a model"), "scope, online timing, daytime and no-model limits precede opt-in");
  check(panelText().includes("No entries yet"), "empty snapshot has useful copy");
  const first = dialog().querySelector("button"), last = [...dialog().querySelectorAll("button")].at(-1);
  first.focus(); key("Tab", true);
  check(document.activeElement === last, "Shift+Tab wraps inside the dialog");
  key("Tab"); check(document.activeElement === first, "Tab wraps back to the first control");
  await click(button("Enable natural follow-ups"));
  check(calls.at(-1).action === "setEnabled" && calls.at(-1).expectedRevision === 2 && calls.at(-1).enabled === true, "explicit enable sends consent CAS revision");
  check(panelText().includes("Enabled for this session") && button("Disable natural follow-ups"), "enable result displays state and a disable action");

  state.items = [item("complete-me"), { ...item("cancel-me"), summary: "Second intention" }];
  const beforeRefresh = calls.length;
  await click(button("Refresh"));
  check(calls.length === beforeRefresh + 1 && JSON.stringify(calls.at(-1)) === '{"action":"snapshot"}', "manual refresh reads only; never advances time");
  check(panelText().includes("我准备整理书桌。") && panelText().includes("整理书桌") && panelText().includes("Follow-up due:"), "waiting entry shows quote, summary, due time and status");
  check(!panelText().includes("Target date:") && !panelText().includes("Questions today:"), "legacy snapshot omits unsupported calendar and rate metadata without inventing values");
  await click(button("Mark complete"));
  check(calls.at(-1).action === "complete" && calls.at(-1).expectedRevision === 4 && panelText().includes("Completed"), "complete uses the item revision and renders completion");
  await click(button("Cancel follow-up"));
  check(calls.at(-1).action === "cancel" && panelText().includes("Cancelled"), "cancel renders the cancelled entry");
  check(!button("Mark complete") && !button("Cancel follow-up"), "terminal entries expose no mutation buttons");

  // This fixture supplies authoritative bridge snapshots, not a second parser or scheduler.
  const scheduled = {
    ...item("dated"), quote: "我明天准备整理书桌。", targetDate: "2027-01-02",
    dueAt: Date.parse("2027-01-03T04:00:00Z"), windowEndsAt: Date.parse("2027-01-03T07:00:00Z"),
    timeZone: "Pacific/Honolulu",
  };
  const scheduledTime = value => new Intl.DateTimeFormat("en", {
    dateStyle: "medium", timeStyle: "short", timeZone: scheduled.timeZone,
  }).format(value);
  state.items = [clone(scheduled)];
  state.rateLimit = { dailyLimit: 1, minGapMinutes: 60, deliveredToday: 0, nextAllowedAt: null };
  await click(button("Refresh"));
  check(panelText().includes("Target date: 2027-01-02") && dialog().querySelector('time[datetime="2027-01-02"]'), "target calendar date is rendered literally, without browser timezone conversion");
  check(panelText().includes(scheduledTime(scheduled.dueAt)) && panelText().includes(scheduledTime(scheduled.windowEndsAt)) && panelText().includes("Pacific/Honolulu"), "dated window shows both persisted boundaries in the stored timezone");
  check(panelText().includes("Questions today: 0 / 1") && panelText().includes("60 minutes") && !panelText().includes("Rate-limit eligibility:"), "unused daily allowance and fixed gap render without inventing a next-allowed time");
  check(panelText().includes("one waiting intention") && panelText().includes("我准备明天整理书桌。") && panelText().includes("改到后天。") && panelText().includes("取消了。") && panelText().includes("已经完成。") && panelText().includes("desktop awake"), "help describes bounded tomorrow wording, exact feedback, sole pending item and awake requirement");
  const ordinarySnapshot = clone(state);
  await click(button("Refresh"));
  check(panelText().includes("Waiting") && panelText().includes("Target date: 2027-01-02") && JSON.stringify(state) === JSON.stringify(ordinarySnapshot), "ordinary-chat snapshot preserves the sole waiting item and refresh does not mutate it");
  state.items = [{ ...scheduled, targetDate: "2027-01-03", dueAt: scheduled.dueAt + 86400000, windowEndsAt: scheduled.windowEndsAt + 86400000, revision: 5 }];
  await click(button("Refresh"));
  check(panelText().includes("Target date: 2027-01-03") && !panelText().includes("Target date: 2027-01-02") && dialog().querySelector("blockquote").textContent === scheduled.quote, "processed reschedule updates the date separately from the unchanged original quote");
  await click(button("Cancel follow-up"));
  check(calls.at(-1).expectedRevision === 5 && panelText().includes("Cancelled") && !button("Mark complete"), "rescheduled waiting item cancels immediately with its latest revision");
  state.items = [{ ...scheduled, id: "dated-complete", quote: "我准备明天整理书桌。" }];
  await click(button("Refresh")); await click(button("Mark complete"));
  check(panelText().includes("Completed") && !button("Cancel follow-up"), "alternate tomorrow quote can be completed immediately from the panel");
  state.items = [item("already-asked", "asked"), { ...scheduled, id: "second-waiting" }];
  state.rateLimit = { dailyLimit: 1, minGapMinutes: 60, deliveredToday: 1, nextAllowedAt: Date.parse("2027-01-04T08:00:00Z") };
  await click(button("Refresh"));
  check(panelText().includes("Questions today: 1 / 1") && panelText().includes("Rate-limit eligibility:") && panelText().includes(new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(state.rateLimit.nextAllowedAt)), "used daily allowance shows the stored next eligibility time without implying immediate delivery");
  check(buttons().filter(node => node.textContent.trim() === "Mark complete").length === 1 && panelText().includes("Waiting"), "rate-limited second waiting item stays manageable while asked entry stays terminal");
  check(!dialog().querySelector("input, select") && !button("Reschedule"), "read-only date and fixed limits add no unsupported editor or configurable controls");
  for (const zone of ["+08:00", "UTC+08:00", "+05:30", "-10:00"]) {
    state.items = [{ ...scheduled, timeZone: zone }];
    await click(button("Refresh"));
    const offset = zone === "-10:00" ? -10 : zone === "+05:30" ? 5.5 : 8;
    const expected = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
    check(panelText().includes(zone) && panelText().includes(expected.format(scheduled.dueAt + offset * 3600000)) && panelText().includes(expected.format(scheduled.windowEndsAt + offset * 3600000)), `${zone} fixed-offset schedule renders both times without relying on Intl offset-zone support`);
  }
  state.items = [{ ...scheduled, timeZone: "Unavailable/StoredZone" }];
  await click(button("Refresh"));
  check(panelText().includes(new Date(scheduled.dueAt).toISOString()) && panelText().includes(new Date(scheduled.windowEndsAt).toISOString()) && panelText().includes("Unavailable/StoredZone"), "unresolvable stored zone preserves explicit UTC instants instead of crashing or claiming local times");
  delete state.rateLimit;

  state.items = [item("asked-complete", "asked"), item("asked-cancel", "asked")];
  await click(button("Refresh"));
  check(panelText().includes("Asked · no more questions"), "asked label is terminal and does not claim completion or a reply");
  check(!button("Mark complete") && !button("Cancel follow-up"), "asked entries are terminal and expose no ineffective mutation controls");
  state.items = ["expired", "answered", "superseded"].map(status => item(status, status));
  await click(button("Refresh"));
  check(["Expired", "Answered", "Superseded"].every(status => panelText().includes(status)), "all remaining terminal statuses are translated");
  await click(button("Disable natural follow-ups"));
  check(calls.at(-1).enabled === false && panelText().includes("Off for this session"), "disable is explicit and visible");

  failAction = "snapshot"; await click(button("Refresh"));
  check(document.querySelector("[role=alert]") && button("Retry loading") && !button("Enable natural follow-ups"), "failed load shows retry and hides stale mutation controls");
  await click(button("Retry loading"));
  check(!document.querySelector("[role=alert]") && button("Enable natural follow-ups"), "snapshot retry recovers the panel");
  failAction = "setEnabled";
  const beforeConflict = calls.length;
  await click(button("Enable natural follow-ups"));
  check(calls.length === beforeConflict + 2 && calls.at(-2).action === "setEnabled" && calls.at(-1).action === "snapshot", "conflict refetches without replaying the mutation");
  check(panelText().includes("latest state has been reloaded") && panelText().includes("Off for this session"), "conflict explains recovery without optimistic state");

  deferNext = true; await click(button("Refresh"));
  check(button("Enable natural follow-ups").disabled && button("Refresh").disabled, "refresh disables overlapping mutations and requests");
  key("Escape"); await tick();
  check(!dialog() && document.activeElement === trigger(), "Escape closes even while loading and restores trigger focus");
  await act(async () => { release({ ok: true, data: { ...clone(state), enabled: true, items: [item("late-close")] } }); });
  check(!dialog(), "late response after close cannot reopen the panel");

  state.items = [];
  await click(trigger());
  check(panelText().includes("Off for this session") && !panelText().includes("late-close"), "reopen fetches a fresh snapshot");
  deferNext = true; await click(button("Refresh"));
  const oldRelease = release;
  state = { ...state, sessionId: "next-session", items: [{ ...item("new"), summary: "NEW SESSION" }] };
  await render("next-session");
  await act(async () => { oldRelease({ ok: true, data: { ...clone(state), sessionId: "assistant", items: [{ ...item("old"), summary: "OLD SESSION" }] } }); });
  check(panelText().includes("NEW SESSION") && !panelText().includes("OLD SESSION"), "late old-session result cannot overwrite the current session");
  deferNext = true; await click(button("Refresh"));
  await act(async () => { release({ ok: true, data: { ...clone(state), sessionId: "other-session", items: [{ ...item("other"), summary: "PRIVATE OTHER SESSION" }] } }); });
  check(panelText().includes("primary assistant session changed") && !panelText().includes("PRIVATE OTHER SESSION") && !button("Enable natural follow-ups"), "mismatched response session is rejected and its content hidden");
  await click(button("Retry loading"));

  state.items = [{ ...scheduled, id: "long", summary: "Long summary ".repeat(60), quote: "x".repeat(2000) }];
  state.rateLimit = { dailyLimit: 1, minGapMinutes: 60, deliveredToday: 1, nextAllowedAt: now + 86400000 };
  await click(button("Refresh"));
  check(innerWidth <= 520, "browser fixture uses a narrow viewport");
  const bounds = dialog().getBoundingClientRect();
  const body = document.querySelector(".natural-follow-ups-body");
  check(bounds.left >= 0 && bounds.right <= innerWidth && dialog().scrollWidth <= dialog().clientWidth + 1, "narrow viewport keeps the dialog and long content within width");
  body.scrollTop = body.scrollHeight;
  const cancel = button("Cancel follow-up"); cancel.focus();
  const cancelBounds = cancel.getBoundingClientRect();
  check(body.scrollHeight > body.clientHeight && cancelBounds.bottom <= bounds.bottom + 1 && cancelBounds.top >= bounds.top, "long content scrolls to reachable item controls");

  await act(async () => { await i18next.changeLanguage("zh-CN"); });
  check(trigger().getAttribute("aria-label") === "自然回访" && panelText().includes("开启自然回访") && panelText().includes("默认关闭"), "real Simplified Chinese catalog localizes entry and consent");
  await act(async () => { await i18next.changeLanguage("de"); });
  check(trigger().getAttribute("aria-label") === "Natürliche Nachfragen" && !panelText().includes("assistantNaturalFollowUps."), "other shipped locales use catalog-backed English fallback without raw keys");
  for (const locale of ["de", "en", "es", "fr", "ko", "tr", "zh-CN", "zh-TW"]) {
    await act(async () => { await i18next.changeLanguage(locale); });
    check(!panelText().includes("assistantNaturalFollowUps.") && panelText().includes(i18next.t("assistantNaturalFollowUps.rateUsage", { used: 1, limit: 1 })) && dialog().querySelector('time[datetime="2027-01-02"]'), `${locale} catalog supplies schedule and rate strings without raw keys`);
  }
  const callCount = calls.length;
  flushSync(() => root.unmount()); await tick();
  check(calls.length === callCount, "unmount performs no background API action");
  document.getElementById("results").textContent = JSON.stringify({ checks });
})().catch(error => { document.getElementById("results").textContent = JSON.stringify({ error: String(error), checks }); });
