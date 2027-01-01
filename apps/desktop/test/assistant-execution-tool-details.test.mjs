import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { assistantToolSummary, assistantToolReceipt } = await import("../src/lib/assistant-tool-receipt.ts");
const row = (toolName, toolArgs, receipt, extra = {}) => ({ id: "call", role: "tool", status: "complete", content: "", createdAt: "2027-01-01T10:00:00Z", toolName, toolArgs, toolResult: receipt, toolStatus: "success", ...extra });
const wake = { status: "registered", mode: "wake", taskId: "wake-1", scheduledFor: "2027-01-01T11:00:00Z" };
const reminder = { reminder: { id: "reminder-1", revision: 1, state: "scheduled", dueAt: 1798801200000, text: "Drink water" } };

test("reminder lookup/create/update/cancel and wake/execute/cancel/pause have distinct labels", () => {
  for (const action of ["clock", "count", "list", "get"]) {
    const summary = assistantToolSummary(row("AssistantReminder", { action }, reminder));
    assert.equal(summary.actionKey, "assistantExecutionTools.queryReminder");
    assert.equal(summary.receiptKey, undefined, "a returned schedule from a lookup is not a new registration");
  }
  for (const [action, label] of [["create", "createReminder"], ["update", "updateReminder"], ["cancel", "cancelReminder"]])
    assert.equal(assistantToolSummary(row("AssistantReminder", { action }, reminder)).actionKey, `assistantExecutionTools.${label}`);
  for (const [toolArgs, label] of [[{ mode: "wake" }, "wake"], [{ mode: "wake", wakeAction: "schedule" }, "wake"], [{ mode: "wake", wakeAction: "cancel" }, "cancelWake"], [{ mode: "wake", wakeAction: "pause" }, "pauseWake"], [{ mode: "execute" }, "execute"], [{}, "execute"]])
    assert.equal(assistantToolSummary(row("AssistantProposeTask", toolArgs, wake)).actionKey, `assistantExecutionTools.${label}`);
  for (const message of [row("FuturePlugin", {}, wake), row("AssistantReminder", { action: "unknown" }, reminder), row("AssistantProposeTask", { mode: "future" }, wake)])
    assert.deepEqual(assistantToolSummary(message), { actionKey: undefined, receiptKey: undefined });
});

test("only real, successful, complete, matching receipts can say registered", () => {
  const message = row("AssistantProposeTask", { mode: "wake" }, wake);
  for (const toolResult of [wake, JSON.stringify(wake), { details: wake }, { content: [{ type: "text", text: JSON.stringify(wake) }] }]) {
    assert.deepEqual(assistantToolReceipt({ ...message, toolResult }), wake);
    assert.equal(assistantToolSummary({ ...message, toolResult }).receiptKey, "assistantExecutionTools.registered");
  }
  for (const change of [{ toolStatus: "denied" }, { toolStatus: "error" }, { toolStatus: "running" }, { isError: true }, { error: { code: "DENIED", message: "blocked" } }, { status: "aborted" }, { status: "error" }, { displayTruncated: true }, { toolResult: undefined }, { toolResult: "not JSON" }, { toolResult: {} }, { toolResult: { status: "registered", taskId: "wake-1" } }, { toolResult: { ...wake, taskId: undefined } }, { toolArgs: { mode: "wake", wakeAction: "cancel" } }, { toolArgs: { mode: "wake", wakeAction: "pause" } }])
    assert.equal(assistantToolSummary({ ...message, ...change }).receiptKey, undefined, JSON.stringify(change));
  assert.equal(assistantToolSummary(row("AssistantReminder", { action: "create" }, reminder)).receiptKey, "assistantExecutionTools.registered");
  assert.equal(assistantToolSummary(row("AssistantReminder", { action: "update" }, { reminder: { ...reminder.reminder, state: "cancelled" } })).receiptKey, undefined);
  for (const [status, expected] of [["awaiting_user_confirmation", "awaitingConfirmation"], ["registering", "registering"], ["scheduled", "registered"], ["registered", "registered"], ["cancelled", undefined]])
    assert.equal(assistantToolSummary(row("AssistantProposeTask", {}, { status, proposalId: "proposal-1" })).receiptKey, expected && `assistantExecutionTools.${expected}`);
  for (const result of [wake, { status: "scheduled", taskId: "" }, { status: "registered", proposalId: " " }])
    assert.equal(assistantToolSummary(row("AssistantProposeTask", { mode: "execute" }, result)).receiptKey, undefined, "execute needs a matching nonempty receipt");
  assert.equal(assistantToolSummary(row("AssistantProposeTask", { mode: "wake", ...wake }, undefined, { content: "" })).receiptKey, undefined, "arguments are never used as receipts");
});

test("business rejection and failure override transport completion, never input or nested data", () => {
  for (const [toolName, toolArgs] of [["AssistantProposeTask", { mode: "wake" }], ["AssistantProposeTask", { mode: "execute" }], ["AssistantReminder", { action: "get" }], ["AssistantReminder", { action: "create" }]]) {
    for (const [result, expected] of [[{ status: "rejected", reason: "consent_required" }, "rejected"], [{ status: "failed", error: "save_failed" }, "failed"], [{ ok: false, error: "unavailable" }, "failed"], [{ isError: true, message: "invalid_due_time" }, "failed"], [{ ...wake, ok: false }, "failed"], [{ ...reminder, isError: true }, "failed"]]) {
      for (const receipt of [result, JSON.stringify(result), { details: result }, { content: [{ type: "text", text: JSON.stringify(result) }] }]) {
        const message = row(toolName, toolArgs, receipt);
        assert.equal(assistantToolSummary(message).receiptKey, `assistantExecutionTools.${expected}`);
        assert.deepEqual(assistantToolReceipt(message), result, "summary never rewrites the actual receipt");
        assert.equal(assistantToolSummary({ ...message, displayTruncated: true }).receiptKey, undefined);
      }
    }
  }
  for (const flag of [{ ok: false }, { isError: true }])
    assert.equal(assistantToolSummary(row("AssistantProposeTask", { mode: "wake" }, { ...flag, details: wake })).receiptKey, "assistantExecutionTools.failed");
  assert.equal(assistantToolSummary(row("AssistantProposeTask", { mode: "wake", status: "rejected", ok: false, isError: true }, wake)).receiptKey, "assistantExecutionTools.registered", "input flags are not receipts");
  assert.equal(assistantToolSummary(row("AssistantReminder", { action: "get" }, { reminders: [{ status: "failed" }] })).receiptKey, undefined, "query data is not the call outcome");
  assert.equal(assistantToolSummary(row("FutureTool", {}, { status: "rejected" })).receiptKey, undefined);
});
