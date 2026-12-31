import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { beginRecovery, providerRetryHistory, replaceHistory, replacePrompt, replaceTools, restoreAgentContext } from "./agent-transcript.js";

const tool: AgentTool = {
  name: "read", label: "Read", description: "Read a file", parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};
const user: AgentMessage = { role: "user", content: "continue", timestamp: 1 };

it("keeps Pi instructions and sections when replacing only tools", () => {
  const { state } = new Agent({ streamFn: () => { throw new Error("offline"); }, initialState: { systemPrompt: "base", tools: [tool] } });
  state.messages = [...state.messages, user, {
    role: "system", content: "hint", sections: { task: "current" }, timestamp: 2,
  }];
  const prompt = state.systemPrompt;
  const next = { ...tool, name: "inspect" };
  const prefix = state.messages.slice();
  replaceTools(state, [next]);
  expect(state.systemPrompt).toBe(prompt);
  expect(state.messages.slice(0, prefix.length)).toEqual(prefix);
  expect(getCurrentSystemMessage(state.messages)?.sections).toEqual({ task: "current" });
  expect(getCurrentTools(state.messages)).toEqual([toToolDeclaration(next)]);
  expect(state.tools).toEqual([next]);
});

it("restores history under the active prompt and isolates turn arrays", () => {
  const { state } = new Agent({ streamFn: () => { throw new Error("offline"); }, initialState: { systemPrompt: "active" } });
  const history: AgentMessage[] = [{ role: "system", content: "obsolete", timestamp: 0 }, user];
  const turn = restoreAgentContext(state, history, [tool]);
  expect(turn.messages).toEqual(state.messages);
  turn.messages.pop();
  turn.tools?.pop();
  expect(state.systemPrompt).toBe("active");
  expect(state.messages).toEqual([expect.objectContaining({ role: "system" }), user]);
  expect(state.tools).toEqual([tool]);
  expect(history[0]).toMatchObject({ content: "obsolete" });
});

it("removes only the temporary recovery section across Pi updates", () => {
  const { state } = new Agent({ streamFn: () => { throw new Error("offline"); }, initialState: { systemPrompt: "base" } });
  state.messages = [...state.messages, {
    role: "system", content: "", sections: { project: "old", "asterdesk.recovery": "owned" }, timestamp: 0,
  }, user];
  const restore = beginRecovery(state, "retry");
  expect(state.systemPrompt).toBe("base\n\nold\n\nowned\n\nretry");
  state.messages = [...state.messages, {
    role: "system", content: "", sections: { project: "new" }, timestamp: 2,
  }];
  replaceTools(state, [tool]);
  restore();
  expect(state.systemPrompt).toBe("base\n\nnew\n\nowned");
  expect(getCurrentTools(state.messages)).toEqual([toToolDeclaration(tool)]);
  expect(state.messages.filter(message => message.role !== "system")).toEqual([user]);
});

it("cleans up a flattened recovery prompt but respects a newer prompt", () => {
  const { state } = new Agent({ streamFn: () => { throw new Error("offline"); }, initialState: { systemPrompt: "base" } });
  const restore = beginRecovery(state, "retry");
  replacePrompt(state, state.systemPrompt);
  restore();
  expect(state.systemPrompt).toBe("base");
  const finish = beginRecovery(state, "retry");
  replacePrompt(state, "reloaded");
  finish();
  expect(state.systemPrompt).toBe("reloaded");
});

it("replays only live Pi sections across history replacement and restoration", () => {
  const { state } = new Agent({ streamFn: () => { throw new Error("offline"); }, initialState: { systemPrompt: "base", tools: [tool] } });
  state.messages = [...state.messages,
    { role: "system", content: "", sections: { project: "old", task: "done" }, timestamp: 1 },
    { role: "system", content: "hint", sections: { project: "current", task: null }, timestamp: 2 },
  ];
  const history: AgentMessage[] = [
    { role: "system", content: "obsolete", sections: { project: "untrusted" }, toolsAdded: [toToolDeclaration(tool)], timestamp: 0 },
    user,
  ];
  replaceHistory(state, history);
  expect(state.messages[0]).toMatchObject({ sections: { project: "current" } });
  const turn = restoreAgentContext(state, history, []);
  expect(getCurrentTools(turn.messages)).toEqual([]);
  expect(turn.messages.filter(message => message.role !== "system")).toEqual([user]);
  expect(getCurrentSystemMessage(turn.messages)?.sections).toEqual({ project: "current" });
  state.messages = [...turn.messages, { role: "system", content: "", sections: { project: "updated" }, timestamp: 3 }];
  expect(state.systemPrompt).toBe("base\n\nhint\n\nupdated");
});

it("never retries across later input, successful replies or cancellation", () => {
  const failed: AgentMessage = {
    role: "assistant", content: [], api: "openai-completions", provider: "local", model: "fixture",
    stopReason: "error", timestamp: 2,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const update: AgentMessage = { role: "system", content: "hint", timestamp: 3 };
  const history = [user, failed, update];
  expect(providerRetryHistory(history)).toEqual([user, update]);
  expect(history).toEqual([user, failed, update]);
  expect(providerRetryHistory([failed, user, update])).toBeUndefined();
  expect(providerRetryHistory([update])).toBeUndefined();
  for (const stopReason of ["stop", "aborted", "toolUse"] as const) {
    expect(providerRetryHistory([user, { ...failed, stopReason }, update])).toBeUndefined();
  }
});
