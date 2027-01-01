import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "../../../../packages/i18n/src/index.ts";
import { IPC } from "../../../../packages/shared/src/protocol.ts";
import { useAssistantExecution } from "../../src/features/chat/transcript/AssistantExecution.tsx";
import { buildTranscriptEntries } from "../../src/lib/assistant-turns.ts";
import { useAppStore } from "../../src/stores/app-store.ts";
import "../../src/styles/tokens.css";
import "../../src/features/chat/transcript/assistant-conversation.css";
import "@asterdesk/chat-ui/messages.css";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const checks = [], calls = [], pending = [];
const check = (pass, message) => checks.push({ pass: Boolean(pass), message });
const root = createRoot(document.getElementById("root"));
const tick = async () => { await act(async () => {}); };
const click = async node => { if (!node) throw Error("Missing control"); flushSync(() => node.click()); await tick(); };
const row = (id, toolName, toolArgs, result, extra = {}) => ({ id, role: "tool", toolName, toolArgs, toolResult: result, content: "", status: "complete", toolStatus: "success", createdAt: "2027-01-01T10:00:00Z", ...extra });
const wakeReceipt = { mode: "wake", status: "registered", taskId: "wake-real", scheduledFor: "2027-01-01T11:00:00Z" };
const businessReceipts = [
  ["business-rejected", "AssistantProposeTask", { mode: "wake" }, { status: "rejected", reason: "consent_required", mode: "wake" }, "Rejected"],
  ["business-failed", "AssistantProposeTask", { mode: "execute" }, { status: "failed", proposalId: "proposal-failed", error: "dispatch_failed" }, "Failed"],
  ["business-not-ok", "AssistantReminder", { action: "get" }, { ok: false, error: "reminder_unavailable" }, "Failed"],
  ["business-is-error", "AssistantReminder", { action: "create" }, { isError: true, message: "invalid_reminder_time" }, "Failed"],
];
const messages = [
  row("query", "AssistantReminder", { action: "get", id: "alarm-1" }, JSON.stringify({ reminder: { id: "alarm-1", state: "scheduled" } })),
  row("wake", "AssistantProposeTask", { mode: "wake", title: "Check on draft", startAt: "2027-01-01T11:00:00Z", prompt: "Look at the latest draft context" }, { content: [{ type: "text", text: JSON.stringify(wakeReceipt) }] }, { toolDurationMs: 1500, thinking: "PRIVATE_TOOL_THINKING" }),
  row("denied", "AssistantProposeTask", { mode: "wake" }, "PERMISSION_DENIED: consent is off", { toolStatus: "denied" }),
  row("failed", "AssistantReminder", { action: "create", text: "Water" }, undefined, { toolStatus: "error", error: { code: "INVALID_INPUT", message: "Invalid due time" } }),
  row("history", "AssistantReminder", undefined, "DISPLAY_PREVIEW_ONLY", { displayTruncated: true }),
  row("other-history", "Read", { path: "unopened" }, "unopened preview", { displayTruncated: true }),
  row("unknown", "FutureTool", { exactInput: "long-" + "x".repeat(600) }, { details: { result: "real generic output" } }),
  row("empty", "FutureEmpty", undefined, undefined),
  ...businessReceipts.map(([id, toolName, args, receipt]) => row(id, toolName, args, JSON.stringify(receipt))),
  row("input-failure-only", "AssistantProposeTask", { mode: "wake", status: "rejected", ok: false, isError: true }, wakeReceipt),
];
const full = (id = "history", extra = {}) => row(id, "AssistantReminder", { action: "create", text: "REAL_HISTORY_INPUT" }, JSON.stringify({ reminder: { id: "alarm-2", state: "scheduled", text: extra.content ?? "REAL_HISTORY_RECEIPT" } }), extra);
window.piDesktop = { platform: "win32", invoke(channel, input) {
  if (channel !== IPC.invoke.sessionGetMessage) throw Error("Unexpected IPC: " + channel);
  calls.push(structuredClone(input));
  return new Promise(resolve => pending.push(resolve));
} };
function Harness({ sessionId, rows = messages, live = false }) {
  const entry = React.useMemo(() => buildTranscriptEntries([{ id: "owner", role: "user", content: "Hello", status: "complete", createdAt: "2027-01-01T09:59:00Z" }, ...rows]).entries.find(item => item.kind === "assistant-turn"), [rows]);
  const execution = useAssistantExecution(sessionId, undefined, [entry], undefined, [], live ? { entry, startedAt: 1798797600000 } : undefined);
  return <><button data-assistant-execution={entry.requestId ?? entry.id} onClick={event => execution.menuAction(event.currentTarget)?.()}>Open execution fixture</button>{execution.dialog}</>;
}
const render = async (sessionId = "assistant-a", rows = messages, live = false) => {
  flushSync(() => root.render(<React.StrictMode><Harness sessionId={sessionId} rows={rows} live={live} /></React.StrictMode>));
  await tick();
};
const select = async (activeSessionId, selectingSessionId) => { await act(async () => useAppStore.setState({ activeSessionId, selectingSessionId })); };
const dialog = () => document.querySelector("dialog");
const heading = id => document.querySelector(`[data-message-id="${id}"] > button`);
const body = id => document.getElementById(heading(id)?.getAttribute("aria-controls"));
const open = async () => click(document.querySelector("button[data-assistant-execution]"));
const close = async () => click(dialog().querySelector("header button"));
const reply = async value => { await act(async () => pending.shift()(value)); };

window.fixtureDone = (async () => {
  await i18next.use(initReactI18next).init({ lng: "en", fallbackLng: "en", initImmediate: false,
    resources: Object.fromEntries(Object.entries(catalogs).map(([locale, catalog]) => [locale, { translation: catalog }])) });
  await select("assistant-a"); await render(); await open();
  check(dialog().open && calls.length === 0, "opening execution modal does not fetch tool details");
  check(heading("wake").tagName === "BUTTON" && heading("wake").getAttribute("aria-expanded") === "false", "tool disclosure is a collapsed native keyboard button");
  check(heading("wake").textContent.includes("Schedule wake") && heading("wake").textContent.includes("Registered") && heading("wake").textContent.includes("1"), "folded wake title shows action, actual registration and duration");
  check(heading("query").textContent.includes("Query reminders") && !heading("query").textContent.includes("Registered"), "a reminder query returning a saved schedule never claims registration");
  check(heading("denied").textContent.includes("Denied") && heading("failed").textContent.includes("Failed"), "denied and failed outcomes remain visible while folded");
  heading("wake").focus(); check(document.activeElement === heading("wake"), "tool heading accepts keyboard focus in the modal");
  await click(heading("wake"));
  check(heading("wake").getAttribute("aria-expanded") === "true" && body("wake"), "pointer expansion links its accessible detail region");
  check(body("wake").textContent.includes("Look at the latest draft context") && body("wake").textContent.includes("wake-real") && body("wake").textContent.includes("2027-01-01T11:00:00Z"), "expanded wake shows actual input and actual returned receipt");
  check(!dialog().textContent.includes("PRIVATE_TOOL_THINKING") && calls.length === 0, "tool expansion never displays private thinking or rereads complete messages");
  await click(heading("denied")); await click(heading("failed"));
  check(body("denied").textContent.includes("PERMISSION_DENIED") && body("failed").textContent.includes("Invalid due time"), "denial and failure details show real diagnostics");
  for (const [id, , , receipt, label] of businessReceipts) {
    const status = heading(id).querySelector("[role=status]").textContent;
    check(status === label && !heading(id).textContent.includes("Registered"), `${id}: business outcome overrides completed transport while collapsed`);
    await click(heading(id));
    check(Object.values(receipt).every(value => body(id).textContent.includes(String(value))), `${id}: expansion preserves every original receipt value`);
  }
  check(heading("input-failure-only").querySelector("[role=status]").textContent === "Registered", "failure-shaped arguments never replace the real successful receipt");
  await click(heading("empty"));
  check(body("empty").textContent.includes("No input recorded") && body("empty").textContent.includes("No result recorded"), "missing payloads have explicit empty states");
  await click(heading("unknown"));
  check(heading("unknown").textContent.includes("FutureTool") && body("unknown").textContent.includes("exactInput") && body("unknown").textContent.includes("real generic output"), "unknown tools retain generic names and real input/output");
  check(document.documentElement.scrollWidth <= innerWidth && heading("unknown").getBoundingClientRect().right <= innerWidth, "long tool content preserves the narrow viewport and reachable heading");

  await click(heading("history"));
  check(calls.length === 1 && calls[0].id === "assistant-a" && calls[0].messageId === "history", "only the selected clipped tool loads through session/message detail IPC");
  check(body("history").getAttribute("aria-busy") === "true" && !body("history").textContent.includes("DISPLAY_PREVIEW_ONLY"), "loading does not misrepresent clipped preview as full output");
  await reply({ ok: false, error: { code: "OFFLINE", message: "fixture offline" } });
  check(body("history").querySelector("[role=alert]") && body("history").textContent.includes("Retry"), "detail read errors expose a translated retry action");
  await click(body("history").querySelector("button"));
  check(calls.length === 2 && body("history").getAttribute("aria-busy") === "true", "retry restarts only the requested historical read");
  await reply({ ok: true, data: { message: full() } });
  check(body("history").textContent.includes("REAL_HISTORY_INPUT") && body("history").textContent.includes("REAL_HISTORY_RECEIPT") && heading("history").textContent.includes("Registered"), "history recovery supplies real input, receipt and action summary");
  check(messages[4].displayTruncated && messages[4].toolArgs === undefined, "detail recovery does not mutate the transcript preview");
  await click(heading("history")); await click(heading("history"));
  await reply({ ok: true, data: { message: null } });
  check(body("history").textContent.includes("unavailable") && body("history").querySelector("button"), "missing historical detail is unavailable and retryable");
  await click(body("history").querySelector("button"));
  await click(heading("history"));
  await reply({ ok: true, data: { message: full("history", { content: "STALE_COLLAPSE" }) } });
  check(!body("history") && !dialog().textContent.includes("STALE_COLLAPSE"), "collapse fences a late result");

  await click(heading("history")); const beforeClose = calls.length; await close();
  await reply({ ok: true, data: { message: full("history", { content: "STALE_CLOSE" }) } });
  await open();
  check(!body("history") && calls.length === beforeClose && !dialog().textContent.includes("STALE_CLOSE"), "closing releases detail readers and reopening starts collapsed without fetching");
  await click(heading("history")); const beforeSwitch = calls.length;
  await select("assistant-b"); await render("assistant-b");
  check(!dialog(), "switching the dialog session closes the selected execution");
  await reply({ ok: true, data: { message: full("history", { content: "STALE_SESSION_A" }) } });
  await open(); await click(heading("history"));
  check(calls.length === beforeSwitch + 1 && calls.at(-1).id === "assistant-b", "same message IDs in a new session load with the dialog's explicit session owner");
  await reply({ ok: true, data: { message: full("history", { content: "SESSION_B_ONLY" }) } });
  check(body("history").textContent.includes("SESSION_B_ONLY") && !dialog().textContent.includes("STALE_SESSION_A"), "late prior-session payload never enters the new dialog");

  await click(heading("history")); await click(heading("history")); const beforeSelecting = calls.length;
  await select("assistant-b", "assistant-c");
  await reply({ ok: true, data: { message: full("history", { content: "STALE_SELECTION" }) } });
  check(body("history").textContent.includes("unavailable") && !dialog().textContent.includes("STALE_SELECTION"), "navigation-in-progress fences detail results even before owner props change");
  await close(); await select("assistant-b"); await open();
  check(calls.length === beforeSelecting, "closed tools do not refetch on navigation changes");
  await click(heading("history"));
  await reply({ ok: true, data: { message: full("wrong-id") } });
  check(body("history").querySelector("[role=alert]"), "mismatched returned message IDs are rejected by the existing hook");
  const liveRow = row("live", "AssistantProposeTask", { mode: "wake" }, undefined, { toolStatus: "running" });
  await close(); await render("assistant-b", [liveRow], true); await open(); await click(heading("live"));
  check(heading("live").textContent.includes("Running") && body("live").textContent.includes("Waiting for a result"), "live calls show their running and waiting states without claiming registration");
  const beforeLiveReceipt = calls.length;
  await render("assistant-b", [{ ...liveRow, toolStatus: "success", toolResult: wakeReceipt }]);
  check(heading("live").getAttribute("aria-expanded") === "true" && heading("live").textContent.includes("Registered") && body("live").textContent.includes("wake-real") && calls.length === beforeLiveReceipt, "a live call keeps its expansion and shows the actual arriving receipt without a detail read");
  await close(); await select("assistant-b"); await render("assistant-b"); await open();
  await act(async () => i18next.changeLanguage("zh-CN"));
  check(heading("wake").textContent.includes("登记") && heading("query").textContent.includes("查询"), "action and receipt strings are localized in Simplified Chinese");
  check(heading("business-rejected").querySelector("[role=status]").textContent === "已拒绝" && heading("business-failed").querySelector("[role=status]").textContent === "失败", "business rejection and failure labels are localized");
  await act(async () => i18next.changeLanguage("en"));
  const viewport = dialog().getBoundingClientRect();
  check(viewport.left >= 0 && viewport.right <= innerWidth && dialog().querySelector("header button").getBoundingClientRect().right <= innerWidth, "narrow dialog keeps its close control inside the viewport");
  heading("wake").focus();
  return { checks, calls: calls.length };
})().catch(error => ({ error: error.stack, checks }));
