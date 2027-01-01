import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { assistantReminderTurn } = await import("../electron/main/runtime/assistant-reminder-turn.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");

test("reminder turn admission uses the active session-scoped tool identity and expires with the turn", () => {
  const activeTurns = new Map([["owner", "turn-1"], ["other", "turn-2"]]);
  const tools = new Map();
  const { activeToolCallKey } = createSessionCoordination({ activeTurns });
  const get = (session, call) => assistantReminderTurn(activeTurns.get(session), tools.get(activeToolCallKey(session, call)));
  tools.set(activeToolCallKey("owner", "call"), { toolName: "AssistantReminder", turnId: "turn-1" });
  assert.equal(get("owner", "call"), "turn-1");
  assert.equal(get("other", "call"), undefined);
  assert.equal(get("owner", "missing"), undefined);
  activeTurns.set("owner", "turn-3");
  assert.equal(get("owner", "call"), undefined);
  activeTurns.delete("owner");
  assert.equal(get("owner", "call"), undefined);
});

test("other tools, delegates, missing turn and stale metadata cannot supply reminder authority", () => {
  const call = { toolName: "AssistantReminder", turnId: "turn-1" };
  for (const change of [{ toolName: "AssistantProposeTask" }, { turnId: undefined }, { turnId: "old" }, { parentToolCallId: "parent" }, { parentToolCallId: "" }, { agentName: "delegate" }, { agentName: "" }])
    assert.equal(assistantReminderTurn("turn-1", { ...call, ...change }), undefined);
  assert.equal(assistantReminderTurn(undefined, call), undefined);
  assert.equal(assistantReminderTurn("turn-1", undefined), undefined);
});
