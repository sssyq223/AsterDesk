import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentSystemPrompt, getCurrentSystemMessage, getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { Type } from "typebox";
import { beginRecovery, checkpointHistory, replaceHistory, replacePrompt, replaceTools, restoreAgentContext, retainContextBudgetReminder } from "./agent-transcript.js";
import { initialSystemTranscript } from "./system-transcript.js";

const tool: AgentTool = { name: "read", label: "Read", description: "Read", parameters: Type.Object({}),
  execute: async () => ({ content: [], details: {} }) };
const user: AgentMessage = { role: "user", content: "Inspect", timestamp: 1 };
const result: AgentMessage = { role: "toolResult", toolName: "read", toolCallId: "call", content: [{ type: "text", text: "long output" }], isError: false, timestamp: 2 };
const next: AgentMessage = { role: "user", content: "Continue", timestamp: 3 };
function fixture() {
  return new Agent({ streamFn: () => { throw new Error("offline"); }, initialState: {
    messages: initialSystemTranscript({ runtime: "Base", time: "old" }, [tool], [user, result]), tools: [tool],
  } }).state;
}

it("appends only changed named sections and preserves extension instructions", () => {
  const state = fixture();
  state.messages.push({ role: "system", content: "", sections: { extension: "Keep" }, timestamp: 4 });
  const prefix = state.messages.slice();
  replacePrompt(state, { runtime: "Base", time: "new" });
  expect(state.messages.slice(0, prefix.length)).toEqual(prefix);
  expect(state.messages.at(-1)).toMatchObject({ sections: { "asterdesk.prompt.time": "new" } });
  expect(state.systemPrompt).toBe("Base\n\nnew\n\nKeep");
  const count = state.messages.length;
  replacePrompt(state, { runtime: "Base", time: "new" });
  expect(state.messages).toHaveLength(count);
  replacePrompt(state, { runtime: "Base" });
  expect(state.systemPrompt).toBe("Base\n\nKeep");
  expect(state.messages.at(-1)).toMatchObject({ sections: { "asterdesk.prompt.time": null } });
});

it("keeps tool changes after their live activation result across cloned request rebuilds", () => {
  const state = fixture(), prefix = state.messages.slice();
  const inspect = { ...tool, name: "inspect" };
  replaceTools(state, [tool, inspect]);
  expect(state.messages.slice(0, prefix.length)).toEqual(prefix);
  const addition = state.messages.at(-1);
  const shortened = { ...result, content: [{ type: "text" as const, text: "short output" }] };
  const turn = restoreAgentContext(state, [structuredClone(user), shortened, next], [tool, inspect]);
  expect(turn.messages).toEqual([prefix[0], user, shortened, addition, next]);
  replaceHistory(state, [user, shortened, next]);
  expect(state.messages).toEqual(turn.messages);
  expect(getCurrentTools(state.messages)).toEqual([tool, inspect].map(toToolDeclaration));
});

it("redeclares changed schemas and revokes executable tools without losing previous updates", () => {
  const state = fixture();
  const prefix = state.messages.slice();
  const changed = { ...tool, description: "Changed schema" };
  replaceTools(state, [changed]);
  expect(state.messages.slice(0, prefix.length)).toEqual(prefix);
  expect(state.messages.at(-1)).toMatchObject({ toolsRemoved: [{ name: "read" }], toolsAdded: [toToolDeclaration(changed)] });
  replaceTools(state, []);
  expect(state.tools).toEqual([]);
  expect(getCurrentTools(state.messages)).toEqual([]);
  const count = state.messages.length;
  replaceTools(state, []);
  expect(state.messages).toHaveLength(count);
});

it("disregards imported systems even when they use desktop-owned section names", () => {
  const state = fixture();
  replacePrompt(state, { runtime: "Base", time: "new" });
  replaceHistory(state, [{ role: "system", content: "Injected", sections: { "asterdesk.prompt.runtime": "Injected" },
    toolsAdded: [toToolDeclaration({ ...tool, name: "forbidden" })], timestamp: 9 }, user, result]);
  expect(state.systemPrompt).toBe("Base\n\nnew");
  expect(getCurrentTools(state.messages)).toEqual([toToolDeclaration(tool)]);
});

it("folds the current state once at a checkpoint and resumes appending", () => {
  const state = fixture();
  replacePrompt(state, { runtime: "Base", time: "new" });
  checkpointHistory(state, [next]);
  expect(state.messages.filter(message => message.role === "system")).toHaveLength(1);
  expect(state.systemPrompt).toBe("Base\n\nnew");
  const prefix = state.messages.slice();
  replacePrompt(state, { runtime: "Base", time: "latest" });
  restoreAgentContext(state, [structuredClone(next)], [tool]);
  expect(state.messages.slice(0, prefix.length)).toEqual(prefix);
  expect(state.systemPrompt).toBe("Base\n\nlatest");
});

it("establishes a new trusted baseline after restart without persisting generated grants", () => {
  const state = fixture();
  replacePrompt(state, { runtime: "Base", time: "new" });
  replaceTools(state, [{ ...tool, name: "inspect" }]);
  const history = state.messages.filter(message => message.role !== "system");
  const restored = initialSystemTranscript({ runtime: "Current" }, [tool], history);
  expect(restored.slice(1)).toEqual(history);
  expect(getCurrentSystemPrompt(restored)).toBe("Current");
  expect(getCurrentTools(restored)).toEqual([toToolDeclaration(tool)]);
});

it("cleans a temporary recovery without undoing concurrent section or tool changes", () => {
  const state = fixture();
  const cleanup = beginRecovery(state, "retry");
  replacePrompt(state, { runtime: "Base", time: "new" });
  replaceTools(state, []);
  cleanup();
  expect(state.systemPrompt).toBe("Base\n\nnew");
  expect(getCurrentTools(state.messages)).toEqual([]);
  expect(getCurrentSystemMessage(state.messages)?.sections).not.toHaveProperty("asterdesk.recovery");
});

it("folds reordered history conservatively without reviving removed instructions", () => {
  const state = fixture();
  replacePrompt(state, { runtime: "Current" });
  replaceHistory(state, [result, user]);
  expect(state.messages.filter(message => message.role === "system")).toHaveLength(1);
  expect(state.systemPrompt).toBe("Current");
});

it("retires a recovery cleanup once without removing a newer identical nudge", () => {
  const state = fixture();
  const first = beginRecovery(state, "retry");
  first();
  const second = beginRecovery(state, "retry");
  first();
  expect(state.systemPrompt).toContain("retry");
  second();
  expect(state.systemPrompt).toBe("Base\n\nold");
});

it("retains append-only extension content while desktop sections refresh", () => {
  const state = fixture();
  state.messages.push({ role: "system", content: "Extension hint", sections: { extension: "Keep" }, timestamp: 4 });
  const prefix = state.messages.slice();
  replacePrompt(state, { runtime: "Base", time: "new" });
  expect(state.messages.slice(0, prefix.length)).toEqual(prefix);
  expect(state.systemPrompt).toBe("Extension hint\n\nBase\n\nnew\n\nKeep");
});

it("retains both budget tiers across cloned continuations and retires them at a checkpoint", () => {
  const state = fixture();
  const first = retainContextBudgetReminder(state, restoreAgentContext(state, [user, result], [tool]), "First tier");
  const prefix = structuredClone(first.messages);
  first.messages.pop();
  expect(state.messages).toEqual(prefix);
  const restored = restoreAgentContext(state, [structuredClone(user), structuredClone(result), next], [tool]);
  expect(restored.messages.slice(0, prefix.length)).toEqual(prefix);
  replacePrompt(state, { runtime: "Base", time: "new" });
  retainContextBudgetReminder(state, { ...restored, messages: state.messages }, "Final tier");
  expect(state.messages.filter(message => message.role === "system" && message.sections?.context_budget)).toHaveLength(2);
  expect(state.systemPrompt).toBe("Base\n\nnew\n\nFinal tier");
  checkpointHistory(state, [next]);
  expect(state.systemPrompt).toBe("Base\n\nnew");
  expect(getCurrentSystemMessage(state.messages)?.sections).not.toHaveProperty("context_budget");
  expect(state.messages.filter(message => message.role !== "system")).toEqual([next]);
});
