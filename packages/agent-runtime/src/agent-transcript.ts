import type { AgentContext, AgentMessage, AgentState } from "@earendil-works/pi-agent-core";
import { createInitialSystemMessage, getCurrentSystemMessage, toToolDeclaration, type SystemMessage } from "@earendil-works/pi-ai";
import { checkpointSystemTranscript, rebuildSystemTranscript, syncSystemPrompt, syncTranscriptTools, type RuntimePrompt } from "./system-transcript.js";

/** Keep prompt and executable tool declarations out of persisted history. */
export function requestMessages(
  context: AgentContext,
  prompt: RuntimePrompt,
): AgentMessage[] {
  return syncTranscriptTools(syncSystemPrompt(context.messages, prompt), context.tools ?? []);
}

function withSystem(messages: AgentMessage[], system: SystemMessage | undefined): AgentMessage[] {
  const history = messages.filter(message => message.role !== "system");
  return system ? [system, ...history] : history;
}

export function missingFinishReceipt(message: AgentMessage): boolean {
  return message.role === "assistant" && message.usage == null &&
    !["stop", "toolUse", "length", "error", "aborted"].includes(message.stopReason);
}

/** Pi system updates change instructions without advancing the conversation. */
export function lastConversationIndex(messages: readonly AgentMessage[], end = messages.length): number {
  let index = end - 1;
  while (messages[index]?.role === "system") index--;
  return index;
}

/** Pi can append system updates after a failed response. Never cross a later turn. */
export function providerRetryHistory(
  messages: readonly AgentMessage[],
  policy: "explicit-error" | "allow-truncated" = "explicit-error",
): AgentMessage[] | undefined {
  const index = lastConversationIndex(messages);
  const failed = messages[index];
  if (failed?.role !== "assistant") return undefined;
  if (failed.stopReason !== "error" && !(policy === "allow-truncated" && missingFinishReceipt(failed))) {
    return undefined;
  }
  const history = messages.slice();
  history.splice(index, 1);
  return history;
}

export function replaceHistory(state: AgentState, messages: AgentMessage[]): void {
  state.messages = projectHistory(state, messages, state.tools);
}

export function replacePrompt(state: AgentState, prompt: RuntimePrompt): void {
  state.messages = requestMessages(state, prompt);
}

export function checkpointHistory(state: AgentState, messages: AgentMessage[]): void {
  state.messages = checkpointSystemTranscript(state.messages, messages, state.tools);
}

/** Keep a once-per-window reminder in the live journal without persisting it. */
export function retainContextBudgetReminder(state: AgentState, context: AgentContext, reminder: string): AgentContext {
  const messages: AgentMessage[] = [...context.messages, { role: "system", content: "",
    sections: { context_budget: reminder }, timestamp: Date.now() }];
  state.messages = messages.slice();
  return { ...context, messages };
}

/** Scope a desktop recovery instruction to one Pi continuation. */
export function beginRecovery(state: AgentState, nudge: string): () => void {
  const before = getCurrentSystemMessage(state.messages);
  const history = state.messages.slice();
  // Pi cannot continue from the assistant response being retried.
  const last = lastConversationIndex(history);
  if (history[last]?.role === "assistant") history.splice(last, 1);
  let key = "asterdesk.recovery";
  while (Object.hasOwn(before?.sections ?? {}, key)) key += ".";
  const system: SystemMessage = {
    role: "system", content: "", timestamp: Date.now(), sections: { [key]: nudge },
  };
  state.messages = [...syncTranscriptTools(history, state.tools), system];
  const temporaryPrompt = state.systemPrompt;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = getCurrentSystemMessage(state.messages);
    if (current?.sections?.[key] === nudge) {
      state.messages = [...state.messages, {
        role: "system", content: "", timestamp: Date.now(), sections: { [key]: null },
      }];
    } else if (state.systemPrompt === temporaryPrompt) {
      // History projection can flatten sections while the request is in flight.
      const tools = state.tools.map(toToolDeclaration);
      state.messages = withSystem(state.messages, before
        ? { ...before, toolsAdded: tools }
        : createInitialSystemMessage("", tools));
    }
  };
}

/** Pi stores executable tools separately from the declarations in its transcript.
 * Project before publishing either list, including when only the tool set changed. */
export function replaceTools(state: AgentState, tools: AgentState["tools"], prompt?: RuntimePrompt): void {
  const messages = prompt === undefined
    ? projectHistory(state, state.messages, tools)
    : requestMessages({ messages: state.messages, tools }, prompt);
  install(state, tools, messages);
}

/** Replay sections from live Pi state only. Imported history cannot grant tools or instructions. */
function projectHistory(
  state: AgentState,
  history: AgentMessage[],
  tools: AgentState["tools"],
): AgentMessage[] {
  return rebuildSystemTranscript(state.messages, history, tools);
}

/** Restore the provider projection and return a turn-local snapshot for Pi's loop. */
export function restoreAgentContext(
  state: AgentState,
  history: AgentMessage[],
  tools: AgentState["tools"],
): AgentContext {
  const messages = projectHistory(state, history, tools);
  install(state, tools, messages);
  return { messages: messages.slice(), tools: tools.slice() };
}

function install(state: AgentState, tools: AgentState["tools"], messages: AgentMessage[]): void {
  state.tools = tools;
  state.messages = messages;
}
