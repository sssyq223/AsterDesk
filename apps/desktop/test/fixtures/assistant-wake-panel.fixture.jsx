import { installNativeTitleTooltips } from "../../src/components/native-title-tooltips.ts";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "../../../../packages/i18n/src/index.ts";
import { IPC } from "../../../../packages/shared/src/protocol.ts";
import { ASSISTANT_WAKE_FAILURE_REASONS } from "../../../../packages/shared/src/assistant-wake-failure.ts";
import { AssistantTopRightBar } from "../../src/components/AssistantTopRightBar.tsx";
import { AssistantPersonaDialog } from "../../src/components/AssistantPersonaDialog.tsx";
import "../../src/styles/tokens.css";
import "../../src/components/assistant-top-right-bar.css";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const checks = [], calls = [];
const check = (condition, message) => checks.push({ pass: Boolean(condition), message });
let renderError;
const root = createRoot(document.getElementById("root"), { onUncaughtError: error => { renderError = error; } });
const tick = async () => { await act(async () => {}); };
const button = label => [...document.querySelectorAll("button")].find(node => node.textContent.trim() === label);
const trigger = () => document.querySelector("button[aria-haspopup=dialog]");
const dialog = () => document.querySelector(".assistant-wake-panel");
const text = () => dialog()?.textContent ?? "";
const failureRegion = () => {
  const control = button(i18next.t("assistantWake.failureDetails"));
  return control && document.getElementById(control.getAttribute("aria-controls"));
};
const detailValues = () => Object.fromEntries([...failureRegion().querySelectorAll("dt")]
  .map(node => [node.textContent, node.nextElementSibling.textContent]));
const inputs = () => [...dialog().querySelectorAll("input")];
const click = async node => { if (!node) throw Error("Missing control"); flushSync(() => node.click()); await tick(); };
const key = (value, shiftKey = false) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true }));
const edit = async (index, value) => {
  const node = inputs()[index];
  if (!node) throw Error("Missing timing input " + index);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const clone = value => structuredClone(value);
const now = Date.parse("2027-01-01T10:00:00Z");
let state = { sessionId: "assistant", state: { enabled: false, paused: false, waiting: false, silentCount: 0, revision: 2, day: "2027-01-01", timeZone: "UTC", used: 0 }, pending: null };
let deferNext = false, release, failKind, failReload = false;
const reminderCalls = [];
window.piDesktop = { platform: "win32", on: () => () => {}, async invoke(channel, input) {
  if (channel === IPC.invoke.assistantReminder) {
    reminderCalls.push(structuredClone(input));
    return { ok: true, data: { ok: true } };
  }
  if (channel === IPC.invoke.settingsGet) return { ok: true, data: {} };
  if (channel === IPC.invoke.assistantSnapshot) return { ok: true, data: { primarySessionId: "assistant", sessions: [{ sessionId: "assistant" }], tasks: [], reminders: [] } };
  if (channel === IPC.invoke.assistantOpen) return { ok: true, data: { sessionId: "assistant" } };
  if (channel === IPC.invoke.sessionGet) return { ok: true, data: { session: { id: "assistant", permissionMode: "ask" } } };
  if (channel === IPC.invoke.providersList) return { ok: true, data: { providers: [] } };
  if (channel !== IPC.invoke.assistantWake) throw Error("Unexpected IPC " + channel);
  calls.push({ channel, ...clone(input) });
  if (deferNext) { deferNext = false; return new Promise(resolve => { release = resolve; }); }
  if ((failKind && failKind === input.kind) || (failReload && input.kind === "wake.snapshot")) {
    failKind = undefined; if (input.kind === "wake.snapshot") failReload = false;
    return { ok: false, error: { code: "CONFLICT", message: "private fixture diagnostic" } };
  }
  if (input.kind === "wake.configure") {
    if (input.expectedRevision !== state.state.revision) throw Error("Missing CAS revision");
    if (input.enabled === true && input.policy !== "idle-v1") throw Error("Missing fresh idle consent");
    for (const field of ["enabled", "paused", "policy", "idleMinutes", "intervalMinutes"]) {
      if (input[field] !== undefined) state.state[field] = input[field];
    }
    state.state.revision++;
    state.pending = null;
    state.state.nextCheckAt = state.state.enabled && !state.state.paused ? now + 45 * 60000 : undefined;
  } else if (input.kind === "wake.runNow") {
    if (!input.confirmed || input.expectedRevision !== state.state.revision || !state.state.enabled || state.state.paused || state.state.waiting || (state.state.cycleChecks ?? 0) >= 2 || ["no_owner", "busy"].includes(state.status)) throw Error("Paid run boundary violated");
    state.state.lastOutcome = "sent"; state.state.lastOutcomeAt = now;
    state.state.cycleChecks = (state.state.cycleChecks ?? 0) + 1;
    state.state.revision++; state.state.waiting = true; state.pending = null;
  } else if (input.kind !== "wake.snapshot") throw Error("Unexpected wake request");
  return { ok: true, data: clone(state) };
} };
function Settings({ sessionId }) {
  const [open, setOpen] = React.useState(false);
  return <><button aria-haspopup="dialog" onClick={() => setOpen(true)}>Settings</button>
    {open && <AssistantPersonaDialog sessionId={sessionId} onClose={() => setOpen(false)} />}</>;
}
const enter = async () => {
  trigger().focus();
  await click(trigger());
  if (renderError) throw renderError;
  const role = document.querySelector("#assistant-tab-role");
  const height = document.querySelector("[role=dialog]").clientHeight;
  const picker = document.querySelector(".assistant-settings-picker");
  if (picker.getClientRects().length) {
    picker.focus();
    await act(async () => { picker.value = "wake"; picker.dispatchEvent(new Event("change", { bubbles: true })); });
  } else {
    role.focus(); key("End"); await tick();
  }
  check((document.activeElement.id === "assistant-tab-wake" || document.activeElement.matches(".assistant-settings-picker")) && document.querySelector("[role=dialog]").clientHeight === height,
    "selector navigates to proactive chat without resizing settings");
};
const render = async (sessionId = "assistant", strict = false) => {
  flushSync(() => root.render(strict ? <React.StrictMode><Settings sessionId={sessionId} /></React.StrictMode> : <Settings sessionId={sessionId} />));
  await tick();
};

(async () => {
  await i18next.use(initReactI18next).init({ lng: "en", fallbackLng: "en", initImmediate: false,
    resources: Object.fromEntries(Object.entries(catalogs).map(([locale, catalog]) => [locale, { translation: catalog }])) });
  flushSync(() => root.render(<AssistantTopRightBar sessionId="assistant" />));
  await tick();
  if (renderError) throw renderError;
  const tools = [...document.querySelectorAll(".assistant-topbar-icon-btn")];
  check(tools.length === 3, "reminders, work and settings are the only quick tools");
  let hovered;
  const host = installNativeTitleTooltips(target => { hovered = target; });
  tools[2].focus();
  for (const tool of tools) {
    const rect = tool.getBoundingClientRect();
    for (const x of [rect.left + 3, rect.left + rect.width / 2]) {
      const hit = document.elementFromPoint(x, rect.top + rect.height / 2);
      hit.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      check(hovered?.anchor === tool && hovered.label === tool.getAttribute("aria-label"),
        "pointer over button edge and icon resolves " + tool.getAttribute("aria-label"));
    }
  }
  host.dispose();
  const chat = document.createElement("div");
  chat.className = "assistant-chat-surface";
  chat.append(document.createElement("div"));
  document.body.append(chat);
  const chatWidth = chat.firstChild.offsetWidth;
  await click(tools[0]);
  check(chat.firstChild.offsetWidth === chatWidth, "reminders leave chat width unchanged");
  const popover = document.querySelector(".assistant-reminder-popover");
  check(popover && popover.getBoundingClientRect().right <= innerWidth, "reminder popover fits the viewport");
  check(getComputedStyle(popover).position === "absolute" && popover.offsetHeight < 460,
    "short reminder list opens a compact anchored popover");
  await click(button("Create reminder"));
  const field = popover.querySelector("input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "Review");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("Create reminder"));
  check(reminderCalls.length === 1 && reminderCalls[0].action === "create" && reminderCalls[0].text === "Review" &&
    reminderCalls[0].requestId && Date.parse(reminderCalls[0].dueAt) > Date.now(), "popover creates one future reminder with request identity");
  await click(tools[1]);
  check(!popover.isConnected && document.querySelector(".assistant-work-overview-popover"), "opening work closes reminders");
  const work = document.querySelector(".assistant-work-overview-popover");
  check(getComputedStyle(work).position === "absolute" && work.offsetHeight < 400,
    "short work list opens a compact anchored popover");
  await click(button("Needs approval"));
  check(button("Needs approval").getAttribute("aria-pressed") === "true" && button("Current").getAttribute("aria-pressed") === "false",
    "work filter changes without dispatching a task");
  check(chat.firstChild.offsetWidth === chatWidth, "work overview leaves chat width unchanged");
  check(getComputedStyle(chat).paddingInlineEnd === "0px", "popover reserves no chat padding");
  await act(async () => { chat.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  check(!work.isConnected, "clicking chat dismisses the popover");
  chat.remove();
  await click(tools[1]);
  await click(document.querySelector(".assistant-work-overview-close"));
  check(document.activeElement === tools[1], "closing work returns focus to the toolbar");
  if (innerWidth >= 1180) {
    flushSync(() => root.unmount());
    document.getElementById("results").textContent = checks.every(item => item.pass)
      ? "wide-toolbar-ok" : JSON.stringify(checks.filter(item => !item.pass));
    return;
  }
  await click(tools[2]);
  await click(document.querySelector(".assistant-style-pill"));
  check(document.querySelector(".assistant-style-example")?.textContent.includes("Example"), "role selection previews the reply locally");
  await click(document.querySelector("#assistant-tab-model"));
  await click(document.querySelector("#assistant-tab-role"));
  check(document.querySelector(".assistant-style-pill").getAttribute("aria-pressed") === "true", "role draft survives tab switching");
  await render();

  check(calls.length === 0, "closed panel makes no API requests");
  deferNext = true; trigger().focus(); await enter();
  check(dialog() && document.querySelector("#assistant-tab-wake").textContent === "Proactive chat", "opening keeps focus on translated tab");
  check(text().includes("Loading…") && !button("Enable paid automatic checks"), "loading offers no guessed consent");
  await act(async () => { release({ ok: true, data: clone(state) }); });
  check(text().includes("Off") && button("Run now…").disabled, "fresh consent is off and manual model use is disabled");
  const rules = dialog().querySelector("details");
  check(!rules.open && !text().includes("Starting a new chat does not resume") &&
    dialog().innerText.includes("may incur provider charges") && dialog().innerText.includes("08:00–22:00"),
    "inactive chat keeps costs and hours visible without pause instructions");
  await click(rules.querySelector("summary"));
  check(rules.open && dialog().innerText.includes("old wake appointments"), "retired appointment consent is explicitly independent");
  check(text().includes("may incur provider charges") && text().includes("remain silent"), "paid automatic silence is disclosed before opt-in");
  check(text().includes("2 checks per silence cycle") && text().includes("4 automatic checks per day") && text().includes("08:00–22:00"), "fixed cycle, daily and local-hour limits are visible");
  check(text().includes("not guaranteed") && text().includes("Existing reminders remain independent"), "no exact itinerary guarantee and independent reminders are explained");
  check(inputs().length === 2 && inputs()[0].value === "45" && inputs()[1].value === "120", "legacy optional timing fields use 45 and 120 minute defaults");
  check(button("Save settings").disabled && text().includes("No checks recorded yet"), "clean settings and empty history are explicit");
  check(inputs().every(node => node.labels.length === 1 && node.getAttribute("aria-describedby")), "both timing inputs have labels and associated constraints");
  const first = document.activeElement, lastControl = document.querySelector(".assistant-persona-actions button:not([hidden])");
  first.focus(); key("Tab", true); check(document.activeElement === lastControl, "Shift+Tab wraps to settings close");
  key("Tab"); check(document.activeElement === first, "Tab wraps to the selected settings tab");
  const beforeEdit = calls.length;
  await edit(0, "60"); await edit(1, "180");
  check(calls.length === beforeEdit && !button("Save settings").disabled, "editing timings never autosaves or enables paid checks");
  const saveRevision = state.state.revision;
  await click(button("Save settings"));
  check(calls.at(-1).expectedRevision === saveRevision && calls.at(-1).idleMinutes === 60 && calls.at(-1).intervalMinutes === 180 && calls.at(-1).enabled === undefined && calls.at(-1).policy === undefined, "Save sends only both integer timings with CAS, not consent");
  check(button("Save settings").disabled && text().includes("Settings saved") && !state.state.enabled, "saved authoritative timings leave automatic checks off");
  for (const [index, invalid] of [[0, ""], [0, "4"], [0, "721"], [0, "5.5"], [1, "1441"], [1, "4"]]) {
    const beforeInvalid = calls.length;
    await edit(index, invalid); await click(button("Save settings"));
    check(calls.length === beforeInvalid && inputs()[index].getAttribute("aria-invalid") === "true" && text().includes("whole minutes"), `invalid timing ${index}:${invalid} shows localized validation without mutation`);
    await edit(index, index === 0 ? "60" : "180");
  }
  await edit(0, "5"); await edit(1, "1440");
  await act(async () => { dialog().querySelector("form").requestSubmit(); });
  check(calls.at(-1).idleMinutes === 5 && calls.at(-1).intervalMinutes === 1440 && text().includes("Settings saved"), "form submission accepts inclusive minimum idle and maximum interval");
  await edit(0, "720"); await edit(1, "5"); await click(button("Save settings"));
  check(calls.at(-1).idleMinutes === 720 && calls.at(-1).intervalMinutes === 5, "opposite inclusive timing boundaries save");
  const enableRevision = state.state.revision;
  await click(button("Enable paid automatic checks"));
  check(calls.at(-1).kind === "wake.configure" && calls.at(-1).enabled === true && calls.at(-1).policy === "idle-v1" && calls.at(-1).expectedRevision === enableRevision, "explicit enable sends fresh idle-v1 consent with CAS");
  check(button("Disable proactive chat") && !button("Run now…").disabled && state.pending === null, "manual check needs no appointment when eligible");
  check(text().includes("Expected next check:") && text().includes("This cycle 0 / 2"), "next opportunity and cycle usage replace appointment display");
  check(text().includes("Today 0 / 4") && text().includes("2027-01-01") && text().includes("UTC"), "authoritative daily usage and zone are visible");

  const beforeRefresh = calls.length; await click(button("Refresh"));
  check(calls.length === beforeRefresh + 1 && calls.at(-1).kind === "wake.snapshot", "refresh reads only a snapshot");
  const pauseRevision = state.state.revision; await click(button("Pause proactive chat"));
  check(calls.at(-1).paused === true && calls.at(-1).expectedRevision === pauseRevision && calls.at(-1).enabled === undefined, "pause is explicit and revisioned");
  check(text().includes("Starting a new chat does not resume"), "manual-pause persistence is explained");
  check(text().includes("Manually paused") && button("Run now…").disabled, "paused state disables manual checks");
  await click(button("Resume proactive chat"));
  check(calls.at(-1).paused === false && calls.at(-1).policy === undefined && state.pending === null, "resume cannot reauthorize or resurrect old appointments");
  const beforeConfirm = calls.length; await click(button("Run now…"));
  check(calls.length === beforeConfirm, "opening paid confirmation never calls a model");
  check(text().includes("current assistant session now") && text().includes("provider charges") && text().includes("not a preview"), "paid confirmation explains real current-session model use");
  check(text().includes("does not reset") && text().includes("remain silent"), "confirmation explains unchanged cycle limits and paid silence");
  check(document.activeElement === button("Go back"), "confirmation focuses its safe action");
  key("Escape"); await tick();
  check(button("Run now…") && document.activeElement === button("Run now…") && calls.length === beforeConfirm, "Escape cancels confirmation and restores focus without model use");
  await click(button("Run now…")); await click(button("Go back"));
  check(calls.length === beforeConfirm && button("Run now…"), "back cancels confirmation without API use");
  const runRevision = state.state.revision;
  await click(button("Run now…")); await click(button("Confirm paid run"));
  check(calls.at(-1).kind === "wake.runNow" && calls.at(-1).confirmed === true && calls.at(-1).expectedRevision === runRevision, "only confirmed paid action sends runNow with CAS");
  check(text().includes("Waiting for your reply") && text().includes("No reply is not consent") && button("Run now…").disabled, "sent text waits for user and blocks manual repetition");
  check(text().includes("Last check: Message sent") && text().includes("Recorded:") && state.state.cycleChecks === 1, "last outcome and time render without resetting cycle usage");
  await click(button("Disable proactive chat"));
  check(calls.at(-1).enabled === false && button("Run now…").disabled, "disable is explicit and blocks manual runs");

  failKind = "wake.snapshot"; await click(button("Refresh"));
  check(document.querySelector("[role=alert]") && button("Retry loading") && !button("Enable paid automatic checks"), "load failure hides stale mutation controls");
  check(!text().includes("private fixture diagnostic"), "raw bridge diagnostics stay private");
  await click(button("Retry loading"));
  check(!document.querySelector("[role=alert]") && button("Enable paid automatic checks"), "explicit loading retry recovers");
  failKind = "wake.configure"; const conflictCalls = calls.length;
  await click(button("Enable paid automatic checks"));
  check(calls.length === conflictCalls + 2 && calls.at(-2).kind === "wake.configure" && calls.at(-1).kind === "wake.snapshot", "failed consent refetches without replaying mutation");
  check(text().includes("Nothing was retried automatically") && text().includes("Off"), "uncertain mutation shows latest authoritative state");
  await edit(0, "80"); failKind = "wake.configure"; const failedSettings = calls.length;
  await click(button("Save settings"));
  check(calls.length === failedSettings + 2 && inputs()[0].value === "720" && !text().includes("Settings saved"), "rejected settings reload authoritative timings without false success");
  state.state.waiting = false; await click(button("Enable paid automatic checks"));
  failKind = "wake.runNow"; const failedRun = calls.length;
  await click(button("Run now…")); await click(button("Confirm paid run"));
  check(calls.length === failedRun + 2 && calls.at(-2).kind === "wake.runNow" && calls.at(-1).kind === "wake.snapshot" && text().includes("A run may already have started"), "uncertain paid run is never automatically retried");
  failKind = "wake.configure"; failReload = true; await click(button("Pause proactive chat"));
  check(button("Retry loading") && !button("Run now…"), "failed recovery clears stale snapshot");
  await click(button("Retry loading"));

  for (const status of ["waiting", "exhausted", "busy", "no_owner", "daily_limit", "quiet_hours", "scheduled"]) {
    state.status = status; state.state.waiting = false; state.state.cycleChecks = 0;
    await click(button("Refresh"));
    check(text().includes(i18next.t(`assistantWake.statuses.${status}`)) && button("Run now…").disabled === ["waiting", "exhausted", "busy", "no_owner"].includes(status), `${status} displays the host reason and correct manual eligibility`);
  }
  delete state.status;
  state.state.cycleChecks = 2; await click(button("Refresh"));
  check(button("Run now…").disabled && text().includes("This cycle 2 / 2"), "cycle exhaustion blocks manual checks even without optional status");
  state.state.cycleChecks = 1;
  for (const outcome of ["sent", "silent", "skipped", "failed", "interrupted"]) {
    state.state.lastOutcome = outcome; state.state.lastOutcomeAt = now; await click(button("Refresh"));
    check(text().includes(i18next.t(`assistantWake.outcomes.${outcome}`)) && text().includes("Recorded:"), `${outcome} outcome and timestamp render`);
  }
  const failure = { phase: "tool_followup", request: 2, code: "PROVIDER_RATE_LIMITED", status: 429, message: "The provider rate-limited the request." };
  state.state.lastOutcome = "failed"; state.state.lastFailure = { ...failure, reasoning: "PRIVATE REASONING", providerBody: "PRIVATE BODY" };
  await click(button("Refresh"));
  check(button("Failure details")?.getAttribute("aria-expanded") === "false" && !text().includes(failure.message), "failure details are collapsed by default");
  const beforeDetails = calls.length;
  await click(button("Failure details"));
  const detailButton = button("Failure details"), detailRegion = document.getElementById(detailButton.getAttribute("aria-controls"));
  check(detailButton.getAttribute("aria-expanded") === "true" && detailRegion?.textContent.includes(failure.message), "expand exposes associated safe failure details");
  check(text().includes("After a read tool") && text().includes("Request") && text().includes("429") && text().includes("PROVIDER_RATE_LIMITED"), "phase, request, status and code identify the exact failed request");
  check(calls.length === beforeDetails && !text().includes("PRIVATE"), "expansion never calls a model or exposes unrecognized private fields");
  await click(button("Refresh"));
  check(button("Failure details").getAttribute("aria-expanded") === "true" && text().includes(failure.message), "refresh retains the matching failure detail");
  state.state.lastFailure.message = "PRIVATE RAW PROVIDER ERROR";
  await click(button("Refresh"));
  check(text().includes(failure.message) && !text().includes("PRIVATE"), "canonical code rebuild hides raw diagnostic messages from the bridge");
  state.state.lastFailure.message = failure.message;
  await act(async () => { await i18next.changeLanguage("zh-CN"); });
  check(button("失败详情") && text().includes("读取工具后续请求") && text().includes("请求序号") && text().includes("状态码"), "failure detail controls and metadata are localized in Chinese");
  await act(async () => { await i18next.changeLanguage("en"); });
  await click(button("Failure details"));
  check(!text().includes(failure.message) && calls.at(-1).kind === "wake.snapshot", "collapsing hides details without any request");
  state.state.lastOutcomeAt = now + 1;
  state.state.lastFailure = { phase: "initial_request", request: 1, code: "NETWORK_ERROR", message: "The provider request failed in transport." };
  await click(button("Refresh"));
  check(button("Failure details").getAttribute("aria-expanded") === "false", "a newer failed attempt resets expansion");
  await click(button("Failure details"));
  check(text().includes("Initial request") && !text().includes("HTTP status"), "initial request without optional HTTP status displays no invented metadata");
  check(!Object.hasOwn(detailValues(), "Reason") && !Object.hasOwn(detailValues(), "Normalized stop reason") && !Object.hasOwn(detailValues(), "Final turn") && !Object.hasOwn(detailValues(), "Text characters"), "legacy diagnostics display no invented reason or response metadata");
  const diagnosticCalls = calls.length;
  const diagnosticModelCalls = calls.filter(call => call.kind === "wake.runNow").length;
  const invalidResponse = { phase: "initial_request", request: 1, code: "INVALID_RESPONSE", message: "PRIVATE RAW RESPONSE", reason: "decision_text_missing", stopReason: "stop", endTurn: false, textChars: 0,
    text: "PRIVATE TEXT", reasoning: "PRIVATE REASONING", body: "PRIVATE BODY", parserError: "PRIVATE PARSER ERROR" };
  state.state.lastFailure = clone(invalidResponse);
  await click(button("Refresh"));
  check(button("Failure details").getAttribute("aria-expanded") === "false" && failureRegion().hidden && !failureRegion().textContent, "new reason and metadata start collapsed with no diagnostic content");
  await click(button("Failure details"));
  check(detailValues().Reason === ASSISTANT_WAKE_FAILURE_REASONS.decision_text_missing && detailValues()["Normalized stop reason"] === "stop" && detailValues()["Final turn"] === "No" && detailValues()["Text characters"] === "0", "expanded diagnostics preserve localized false and zero metadata");
  check(text().includes(i18next.t("assistantWake.failureMessages.INVALID_RESPONSE")) && !text().includes("PRIVATE"), "fine-grained diagnostics retain the generic summary without raw response or parser text");
  const beforeDiagnosticRefresh = calls.length;
  await click(button("Refresh"));
  check(calls.length === beforeDiagnosticRefresh + 1 && calls.at(-1).kind === "wake.snapshot" && button("Failure details").getAttribute("aria-expanded") === "true" && detailValues()["Final turn"] === "No", "matching diagnostic refresh retains expansion and reads only a snapshot");
  const beforeDiagnosticCollapse = calls.length;
  await click(button("Failure details"));
  check(calls.length === beforeDiagnosticCollapse && failureRegion().hidden && !failureRegion().textContent, "collapse removes reason and metadata without any request");
  key("Escape"); await tick();
  const beforeDiagnosticReopen = calls.length;
  await enter();
  check(calls.length === beforeDiagnosticReopen + 1 && calls.at(-1).kind === "wake.snapshot" && button("Failure details").getAttribute("aria-expanded") === "false", "reopening persisted diagnostics reads only a snapshot and resets expansion");
  await click(button("Failure details"));
  check(detailValues().Reason === ASSISTANT_WAKE_FAILURE_REASONS.decision_text_missing && detailValues()["Text characters"] === "0", "reopened diagnostics preserve the authoritative failure and zero count");
  for (const [reason, summary] of Object.entries(ASSISTANT_WAKE_FAILURE_REASONS)) {
    state.state.lastFailure = { ...invalidResponse, reason };
    await click(button("Refresh"));
    if (button("Failure details").getAttribute("aria-expanded") === "false") await click(button("Failure details"));
    check(catalogs.en.assistantWake.failureReasons[reason] === summary && detailValues().Reason === summary, `English reason ${reason} uses the canonical safe summary`);
    await act(async () => { await i18next.changeLanguage("zh-CN"); });
    const translated = catalogs["zh-CN"].assistantWake.failureReasons[reason];
    check(translated && translated !== summary && detailValues()["具体原因"] === translated && detailValues()["标准化停止原因"] === "stop" && detailValues()["是否最终轮次"] === "否" && detailValues()["文本字符数"] === "0" && !text().includes("assistantWake.") && !text().includes("PRIVATE"), `Chinese reason ${reason} and false/zero metadata are localized`);
    await act(async () => { await i18next.changeLanguage("en"); });
  }
  for (const stopReason of ["stop", "length", "toolUse", "error", "aborted"]) {
    state.state.lastFailure = { ...invalidResponse, stopReason, endTurn: true, textChars: 42 };
    await click(button("Refresh"));
    if (button("Failure details").getAttribute("aria-expanded") === "false") await click(button("Failure details"));
    check(detailValues()["Normalized stop reason"] === stopReason && detailValues()["Final turn"] === "Yes" && detailValues()["Text characters"] === "42", `allowlisted stop reason ${stopReason} and true metadata display`);
  }
  await act(async () => { await i18next.changeLanguage("zh-CN"); });
  check(detailValues()["是否最终轮次"] === "是", "Chinese true metadata is localized");
  await act(async () => { await i18next.changeLanguage("en"); });
  for (const reason of [undefined, "PRIVATE UNKNOWN REASON", "__proto__", { text: "PRIVATE REASON" }]) {
    state.state.lastFailure = { ...invalidResponse, reason };
    await click(button("Refresh"));
    if (button("Failure details").getAttribute("aria-expanded") === "false") await click(button("Failure details"));
    const values = detailValues();
    check(!Object.hasOwn(values, "Reason") && !Object.hasOwn(values, "Normalized stop reason") && !Object.hasOwn(values, "Final turn") && !Object.hasOwn(values, "Text characters") && text().includes("INVALID_RESPONSE") && !text().includes("PRIVATE"), `unknown or absent reason ${JSON.stringify(reason)} cannot authorize metadata`);
  }
  for (const [stopReason, endTurn, textChars] of [["PRIVATE STOP", "false", -1], [false, 0, 1.5], [null, null, "0"], [{ text: "PRIVATE STOP" }, "true", Number.MAX_SAFE_INTEGER + 1], ["STOP", [], null]]) {
    state.state.lastFailure = { ...invalidResponse, stopReason, endTurn, textChars };
    await click(button("Refresh"));
    if (button("Failure details").getAttribute("aria-expanded") === "false") await click(button("Failure details"));
    const values = detailValues();
    check(values.Reason === ASSISTANT_WAKE_FAILURE_REASONS.decision_text_missing && !Object.hasOwn(values, "Normalized stop reason") && !Object.hasOwn(values, "Final turn") && !Object.hasOwn(values, "Text characters") && !text().includes("PRIVATE"), `malformed response metadata ${JSON.stringify([stopReason, endTurn, textChars])} is stripped`);
  }
  state.state.lastFailure = { ...invalidResponse, stopReason: "PRIVATE STOP", endTurn: false, textChars: 0 };
  await click(button("Refresh")); await click(button("Failure details"));
  check(!Object.hasOwn(detailValues(), "Normalized stop reason") && detailValues()["Final turn"] === "No" && detailValues()["Text characters"] === "0", "malformed stop reason does not discard independently valid false and zero metadata");
  state.state.lastFailure = { ...invalidResponse, ...failure };
  await click(button("Refresh")); await click(button("Failure details"));
  check(!Object.hasOwn(detailValues(), "Reason") && !Object.hasOwn(detailValues(), "Final turn") && !Object.hasOwn(detailValues(), "Text characters") && !Object.hasOwn(detailValues(), "Normalized stop reason") && text().includes(failure.message), "non-invalid-response codes cannot display injected decision metadata");
  check(calls.slice(diagnosticCalls).every(call => call.kind === "wake.snapshot") && calls.filter(call => call.kind === "wake.runNow").length === diagnosticModelCalls, "diagnostic expansion, refresh, localization and reopen never add model calls");
  state.state.lastOutcome = "silent"; await click(button("Refresh"));
  check(!button("Failure details") && !text().includes(failure.message), "nonfailure outcome cannot display stale failure details");
  delete state.state.lastFailure;
  state.state.lastOutcome = "failed"; await click(button("Refresh"));
  check(!button("Failure details"), "legacy failed outcomes without diagnostics render without invented details");
  for (const zone of ["+08:00", "UTC+08:00", "+05:30", "-10:00", "Unavailable/StoredZone"]) {
    state.state.timeZone = zone; await click(button("Refresh"));
    const offset = zone === "-10:00" ? -10 : zone === "+05:30" ? 5.5 : 8;
    const expected = zone === "Unavailable/StoredZone" ? new Date(state.state.nextCheckAt).toISOString()
      : new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(state.state.nextCheckAt + offset * 3600000);
    check(text().includes(expected), `${zone} renders next check without crashing`);
  }
  state.pending = { title: "OLD PRIVATE TITLE", wakePrompt: "OLD PRIVATE PROMPT", sourceSessionId: "assistant", mode: "wake" };
  await click(button("Refresh"));
  check(!text().includes("OLD PRIVATE") && !text().includes("Cancel pending wake"), "legacy appointment title, prompt and cancellation never render");
  state.state.policy = undefined; await click(button("Refresh"));
  check(button("Enable paid automatic checks") && button("Run now…").disabled && !button("Resume proactive chat"), "legacy enabled state requires new native idle consent");
  await click(button("Enable paid automatic checks"));

  deferNext = true; await click(button("Refresh"));
  check(button("Disable proactive chat").disabled && button("Refresh").disabled && button("Run now…").disabled && inputs().every(node => node.disabled), "in-flight requests disable all overlapping mutations including inputs");
  const onCloseRelease = release; key("Escape"); await tick();
  check(!dialog() && document.activeElement === trigger(), "busy Escape closes and restores toolbar focus");
  const closedCount = calls.length;
  await act(async () => { onCloseRelease({ ok: true, data: { ...clone(state), state: { ...state.state, idleMinutes: 111 } } }); });
  check(!dialog() && calls.length === closedCount, "unmounted response has no UI or follow-on requests");
  await enter();
  check(inputs()[0].value === "720" && calls.at(-1).kind === "wake.snapshot", "reopen reads fresh state without model use");
  deferNext = true; await click(button("Refresh")); const oldRelease = release;
  const oldState = clone(state); oldState.state.lastOutcome = "failed"; oldState.state.lastFailure = { ...invalidResponse, message: "PREVIOUS SESSION DIAGNOSTIC" };
  state = { ...clone(state), sessionId: "next-session", state: { ...state.state, idleMinutes: 90 }, pending: null };
  await render("next-session");
  await act(async () => { oldRelease({ ok: true, data: oldState }); });
  check(inputs()[0].value === "90" && !button("Failure details") && !text().includes("PREVIOUS SESSION") && !text().includes(ASSISTANT_WAKE_FAILURE_REASONS.decision_text_missing), "late previous-session response cannot overwrite current timings or diagnostics");
  check(calls.filter(call => call.kind === "wake.runNow").length === diagnosticModelCalls, "session ownership fences never add model calls");
  deferNext = true; await click(button("Refresh"));
  await act(async () => { release({ ok: true, data: { ...clone(state), sessionId: "other-session", state: { ...state.state, timeZone: "PRIVATE MISMATCH" } } }); });
  check(text().includes("primary assistant session changed") && !text().includes("PRIVATE MISMATCH") && !button("Run now…"), "mismatched snapshot hides all other-session state and controls");
  await click(button("Retry loading"));
  const scope = i18next.t("assistantWake.scope");
  i18next.addResource("en", "translation", "assistantWake.scope", scope + " x".repeat(6000));
  await click(button("Refresh"));
  check(innerWidth <= 520, "test uses a narrow viewport");
  if (!dialog().querySelector("details").open) await click(dialog().querySelector("summary"));
  const body = document.querySelector(".assistant-settings-body"), bounds = body.getBoundingClientRect();
  check(bounds.left >= 0 && bounds.right <= innerWidth && dialog().scrollWidth <= dialog().clientWidth + 1, "long content and timing fields stay inside narrow dialog width");
  body.scrollTop = body.scrollHeight; button("Run now…").focus();
  const runBounds = button("Run now…").getBoundingClientRect();
  check(body.scrollHeight > body.clientHeight && runBounds.bottom <= bounds.bottom + 1 && runBounds.top >= bounds.top, "long content scrolls to reachable manual controls");
  document.querySelector(".assistant-persona-actions button:not([hidden])").focus(); key("Tab");
  check((document.activeElement.id === "assistant-tab-wake" || document.activeElement.matches(".assistant-settings-picker")), "Tab wraps from manual control after adding form inputs");
  i18next.addResource("en", "translation", "assistantWake.scope", scope);
  for (const locale of ["en", "zh-CN", "de", "es", "fr", "ko", "tr", "zh-TW"]) {
    await act(async () => { await i18next.changeLanguage(locale); });
    check(!text().includes("assistantWake.") && document.querySelector("#assistant-tab-wake").textContent === i18next.t("assistantWake.title"), `${locale} uses catalog-backed copy without raw keys`);
  }
  await act(async () => { await i18next.changeLanguage("zh-CN"); });
  check(text().includes("默认关闭") && text().includes("可能产生费用") && document.querySelector("#assistant-tab-wake").textContent === "主动搭话", "Simplified Chinese localizes independent paid idle consent");
  await render("next-session", true); await enter();
  check(dialog() && inputs()[0].value === "90", "StrictMode effect replay still accepts the current snapshot");
  key("Escape"); await tick();
  check(!dialog() && document.activeElement === trigger(), "StrictMode close restores focus");
  flushSync(() => root.unmount()); await tick();
  document.getElementById("results").textContent = JSON.stringify({ checks });
})().catch(error => { document.getElementById("results").textContent = JSON.stringify({ error: error.stack ?? String(error), checks }); });
