import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "../../../../packages/i18n/src/index.ts";
import { IPC } from "../../../../packages/shared/src/protocol.ts";
import { AssistantWakePanel } from "../../src/components/AssistantWakePanel.tsx";
import "../../src/styles/tokens.css";
import "../../src/components/assistant-top-right-bar.css";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const checks = [], calls = [];
const check = (condition, message) => checks.push({ pass: Boolean(condition), message });
const root = createRoot(document.getElementById("root"));
const tick = async () => { await act(async () => {}); };
const button = label => [...document.querySelectorAll("button")].find(node => node.textContent.trim() === label);
const trigger = () => document.querySelector("button[aria-haspopup=dialog]");
const dialog = () => document.querySelector("[role=dialog]");
const text = () => dialog()?.textContent ?? "";
const click = async node => { if (!node) throw Error("Missing control"); flushSync(() => node.click()); await tick(); };
const key = (value, shiftKey = false) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true }));
const clone = value => structuredClone(value);
const now = Date.parse("2027-01-01T10:00:00Z");
const task = (sessionId = "assistant") => ({ id: "wake-1", mode: "wake", sourceSessionId: sessionId, title: "Wake", objective: "Fallback objective", wakePrompt: "Review whether a helpful check-in is needed.", startAt: now + 1800000, state: "scheduled", createdAt: now, updatedAt: now, attempt: 0, dispatchKey: "wake-1", events: [], acceptance: "" });
let state = { sessionId: "assistant", state: { enabled: false, paused: false, waiting: false, silentCount: 0, revision: 2, day: "2027-01-01", timeZone: "UTC", used: 0 }, pending: null };
let deferNext = false, release, failKind, failReload = false;
window.piDesktop = { platform: "win32", async invoke(channel, input) {
  if (channel !== IPC.invoke.assistantWake && channel !== IPC.invoke.assistantControl) throw Error("Unexpected IPC " + channel);
  calls.push({ channel, ...clone(input) });
  if (deferNext) { deferNext = false; return new Promise(resolve => { release = resolve; }); }
  if ((failKind && failKind === input.kind) || (failReload && input.kind === "wake.snapshot")) {
    failKind = undefined; if (input.kind === "wake.snapshot") failReload = false;
    return { ok: false, error: { code: "CONFLICT", message: "private fixture diagnostic" } };
  }
  if (channel === IPC.invoke.assistantControl) {
    if (input.id !== state.pending?.id || input.action !== "cancel") throw Error("Unexpected task control");
    state.pending = null;
    return { ok: true, data: { available: true, tasks: [], sessions: [], pending: [], reports: [] } };
  }
  if (input.kind === "wake.configure") {
    if (input.expectedRevision !== state.state.revision) throw Error("Missing CAS revision");
    if (input.enabled !== undefined) state.state.enabled = input.enabled;
    if (input.paused !== undefined) state.state.paused = input.paused;
    state.state.revision++;
    state.pending = state.state.enabled && !state.state.paused ? task(state.sessionId) : null;
  } else if (input.kind === "wake.runNow") {
    if (!input.confirmed || input.expectedRevision !== state.state.revision || !state.state.enabled || state.state.paused) throw Error("Paid run boundary violated");
    state.state.lastRunAt = now; state.state.revision++; state.state.waiting = true; state.pending = null;
  } else if (input.kind !== "wake.snapshot") throw Error("Unexpected wake request");
  return { ok: true, data: clone(state) };
} };
const render = async (sessionId = "assistant", strict = false) => {
  flushSync(() => root.render(strict ? <React.StrictMode><AssistantWakePanel sessionId={sessionId} /></React.StrictMode> : <AssistantWakePanel sessionId={sessionId} />));
  await tick();
};

(async () => {
  await i18next.use(initReactI18next).init({ lng: "en", fallbackLng: "en", initImmediate: false,
    resources: Object.fromEntries(Object.entries(catalogs).map(([locale, catalog]) => [locale, { translation: catalog }])) });
  await render();
  check(trigger().getAttribute("aria-label") === "Scheduled wake", "toolbar has a translated wake label");
  check(calls.length === 0, "closed panel makes no API requests");
  deferNext = true; trigger().focus(); await click(trigger());
  check(dialog() && document.activeElement === dialog(), "opening focuses the modal");
  check(text().includes("Loading…") && !button("Enable paid automatic wakes"), "loading state offers no guessed consent");
  await act(async () => { release({ ok: true, data: clone(state) }); });
  check(text().includes("Off") && button("Run now…").disabled, "fresh consent is off and manual model use is disabled");
  check(text().includes("previous rule-based follow-up consent does not enable"), "old consent is explicitly independent");
  check(text().includes("may incur provider charges") && text().includes("not chatting"), "automatic paid use is disclosed before opt-in");
  check(text().includes("4 wakes per day") && text().includes("30 minutes apart"), "fixed automatic budget and gap are visible");
  check(text().includes("No wake is currently scheduled"), "empty schedule has explicit copy");
  const first = dialog().querySelector("button"), last = [...dialog().querySelectorAll("button:not(:disabled)")].at(-1);
  first.focus(); key("Tab", true); check(document.activeElement === last, "Shift+Tab stays inside modal");
  key("Tab"); check(document.activeElement === first, "Tab wraps to first enabled control");
  await click(button("Enable paid automatic wakes"));
  check(calls.at(-1).kind === "wake.configure" && calls.at(-1).enabled === true && calls.at(-1).expectedRevision === 2, "explicit enable uses the current CAS revision");
  check(text().includes("Enabled") && button("Disable wakes"), "authoritative enable snapshot updates controls");
  check(text().includes(state.pending.wakePrompt) && text().includes("Scheduled for:"), "returned schedule displays its prompt and next time");
  check(text().includes("Automatic wakes used: 0 / 4") && text().includes("2027-01-01") && text().includes("UTC"), "persisted daily usage and zone are visible");
  check(text().includes("Starting a new chat does not resume"), "manual-pause persistence is explained");
  const beforeRefresh = calls.length; await click(button("Refresh"));
  check(calls.length === beforeRefresh + 1 && calls.at(-1).kind === "wake.snapshot", "refresh only reads a snapshot");
  await click(button("Pause wakes"));
  check(calls.at(-1).paused === true && calls.at(-1).expectedRevision === 3, "pause sends revision and no implicit disable");
  check(text().includes("Manually paused") && button("Run now…").disabled && button("Resume wakes"), "manual pause disables paid runs and exposes explicit resume");
  state.pending = task(); await click(button("Refresh"));
  const cancelCalls = calls.length; await click(button("Cancel pending wake"));
  check(calls.length === cancelCalls + 2 && calls.at(-2).channel === IPC.invoke.assistantControl && calls.at(-2).action === "cancel" && calls.at(-2).id === "wake-1" && calls.at(-1).kind === "wake.snapshot", "pending cancellation uses existing task control then refreshes");
  check(!button("Cancel pending wake") && text().includes("No wake is currently scheduled"), "cancel result removes only the pending schedule");
  check(button("Run now…").disabled && text().includes("Manually paused"), "cancelling does not implicitly resume a manual pause");
  await click(button("Resume wakes"));
  check(calls.at(-1).paused === false && calls.at(-1).expectedRevision === 4, "resume is an explicit revisioned action");
  const beforeConfirm = calls.length; await click(button("Run now…"));
  check(calls.length === beforeConfirm, "opening paid-run confirmation never calls the model");
  check(text().includes("current assistant session now") && text().includes("provider charges") && text().includes("not a preview"), "confirmation explains current-session model use and cost");
  check(text().includes("must not create an automatic successor while manually paused"), "confirmation explains paused successor safety");
  check(document.activeElement === button("Go back"), "confirmation focuses its safe action");
  key("Escape"); await tick();
  check(button("Run now…") && document.activeElement === button("Run now…") && calls.length === beforeConfirm, "Escape cancels confirmation and restores focus without model use");
  await click(button("Run now…")); await click(button("Go back"));
  check(calls.length === beforeConfirm && button("Run now…"), "back cancels confirmation without an API request");
  await click(button("Run now…")); await click(button("Confirm paid run"));
  check(calls.at(-1).kind === "wake.runNow" && calls.at(-1).confirmed === true && calls.at(-1).expectedRevision === 5, "only explicit paid confirmation sends runNow and CAS");
  check(text().includes("Waiting for your reply") && text().includes("No reply is not consent"), "run result shows waiting explanation");
  check(text().includes("Last wake:"), "last-run time comes from returned state");
  await click(button("Disable wakes"));
  check(calls.at(-1).enabled === false && calls.at(-1).expectedRevision === 6 && button("Run now…").disabled, "disable is explicit and blocks further manual runs");

  failKind = "wake.snapshot"; await click(button("Refresh"));
  check(document.querySelector("[role=alert]") && button("Retry loading") && !button("Enable paid automatic wakes"), "snapshot failures hide stale mutation controls and offer retry");
  check(!text().includes("private fixture diagnostic"), "raw bridge diagnostics are not exposed in the UI");
  await click(button("Retry loading"));
  check(!document.querySelector("[role=alert]") && button("Enable paid automatic wakes"), "explicit retry recovers loading failure");
  failKind = "wake.configure"; const conflictCalls = calls.length;
  await click(button("Enable paid automatic wakes"));
  check(calls.length === conflictCalls + 2 && calls.at(-2).kind === "wake.configure" && calls.at(-1).kind === "wake.snapshot", "failed mutation refetches without replaying it");
  check(text().includes("Nothing was retried automatically") && text().includes("Off"), "uncertain action has observable recovery copy and authoritative state");
  await click(button("Enable paid automatic wakes"));
  failKind = "wake.runNow"; const failedRun = calls.length;
  await click(button("Run now…")); await click(button("Confirm paid run"));
  check(calls.length === failedRun + 2 && calls.at(-2).kind === "wake.runNow" && calls.at(-1).kind === "wake.snapshot" && text().includes("A run may already have started"), "uncertain paid run is never automatically retried");
  failKind = "wake.configure"; failReload = true; await click(button("Pause wakes"));
  check(button("Retry loading") && !button("Run now…"), "failed recovery clears the stale snapshot");
  await click(button("Retry loading"));

  deferNext = true; await click(button("Refresh"));
  check(button("Disable wakes").disabled && button("Refresh").disabled && button("Run now…").disabled, "in-flight request disables overlapping actions");
  const onCloseRelease = release; key("Escape"); await tick();
  check(!dialog() && document.activeElement === trigger(), "Escape closes while busy and restores toolbar focus");
  const closedCount = calls.length;
  await act(async () => { onCloseRelease({ ok: true, data: { ...clone(state), pending: { ...task(), wakePrompt: "LATE CLOSED" } } }); });
  check(!dialog() && calls.length === closedCount, "late unmounted response has no UI or follow-on requests");
  await click(trigger());
  check(!text().includes("LATE CLOSED") && calls.at(-1).kind === "wake.snapshot", "reopen reads fresh state without a model call");
  deferNext = true; await click(button("Refresh")); const oldRelease = release;
  state = { ...clone(state), sessionId: "next-session", pending: { ...task("next-session"), wakePrompt: "CURRENT SESSION PROMPT" } };
  await render("next-session");
  await act(async () => { oldRelease({ ok: true, data: { ...clone(state), sessionId: "assistant", pending: { ...task(), wakePrompt: "OLD SESSION PROMPT" } } }); });
  check(text().includes("CURRENT SESSION PROMPT") && !text().includes("OLD SESSION PROMPT"), "late previous-session response cannot overwrite the current panel");
  deferNext = true; await click(button("Refresh"));
  await act(async () => { release({ ok: true, data: { ...clone(state), sessionId: "other-session", pending: { ...task(), wakePrompt: "PRIVATE MISMATCH" } } }); });
  check(text().includes("primary assistant session changed") && !text().includes("PRIVATE MISMATCH") && !button("Run now…"), "mismatched snapshot session hides other-session data and controls");
  await click(button("Retry loading"));
  state.pending.mode = "execute"; await click(button("Refresh"));
  check(text().includes("primary assistant session changed") && !button("Cancel pending wake"), "non-wake pending task is not exposed as a cancellable wake");
  state.pending = { ...task("next-session"), wakePrompt: "x".repeat(12000) }; await click(button("Retry loading"));
  check(innerWidth <= 520, "test uses a narrow viewport");
  const bounds = dialog().getBoundingClientRect(), body = document.querySelector(".assistant-wake-body");
  check(bounds.left >= 0 && bounds.right <= innerWidth && dialog().scrollWidth <= dialog().clientWidth + 1, "long prompt stays inside narrow dialog width");
  body.scrollTop = body.scrollHeight; button("Run now…").focus();
  const runBounds = button("Run now…").getBoundingClientRect();
  check(body.scrollHeight > body.clientHeight && runBounds.bottom <= bounds.bottom + 1 && runBounds.top >= bounds.top, "long content scrolls to reachable model controls");
  for (const zone of ["+08:00", "UTC+08:00", "+05:30", "-10:00", "Unavailable/StoredZone"]) {
    state.state.timeZone = zone; await click(button("Refresh"));
    const offset = zone === "-10:00" ? -10 : zone === "+05:30" ? 5.5 : 8;
    const expected = zone === "Unavailable/StoredZone" ? new Date(state.pending.startAt).toISOString()
      : new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(state.pending.startAt + offset * 3600000);
    check(text().includes(expected), `${zone} renders persisted schedule time without crashing`);
  }
  state.state.silentCount = 2; state.state.used = 4; state.state.waiting = true;
  state.pending = null; await click(button("Refresh"));
  check(text().includes("Consecutive silent wakes: 2") && text().includes("Automatic wakes used: 4 / 4"), "silent and exhausted automatic budget state are shown without inventing a schedule");
  for (const locale of ["en", "zh-CN", "de", "es", "fr", "ko", "tr", "zh-TW"]) {
    await act(async () => { await i18next.changeLanguage(locale); });
    check(!text().includes("assistantWake.") && trigger().getAttribute("aria-label") === i18next.t("assistantWake.title"), `${locale} uses catalog-backed copy without raw keys`);
  }
  await act(async () => { await i18next.changeLanguage("zh-CN"); });
  check(text().includes("默认关闭") && text().includes("模型服务商费用") && trigger().getAttribute("aria-label") === "定时唤醒", "Simplified Chinese localizes independent paid opt-in");
  flushSync(() => root.unmount()); await tick();
  document.getElementById("results").textContent = JSON.stringify({ checks });
})().catch(error => { document.getElementById("results").textContent = JSON.stringify({ error: error.stack ?? String(error), checks }); });
