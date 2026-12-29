import type { AgentContext, AgentMessage, AgentState } from "@earendil-works/pi-agent-core";
import { createInitialSystemMessage, getCurrentSystemMessage, toToolDeclaration, type SystemMessage } from "@earendil-works/pi-ai";

/** Keep prompt and executable tool declarations out of persisted history. */
export function requestMessages(
  context: AgentContext,
  prompt: string,
): AgentMessage[] {
  const system = createInitialSystemMessage(prompt, context.tools?.map(toToolDeclaration));
  return withSystem(context.messages, system);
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

export function replacePrompt(state: AgentState, prompt: string): void {
  state.messages = requestMessages(state, prompt);
}

/** Scope a desktop recovery instruction to one Pi continuation. */
export function beginRecovery(state: AgentState, nudge: string): () => void {
  const before = getCurrentSystemMessage(state.messages);
  const history = state.messages.filter(message => message.role !== "system");
  // Pi cannot continue from the assistant response being retried.
  if (history.at(-1)?.role === "assistant") history.pop();
  let key = "asterdesk.recovery";
  while (Object.hasOwn(before?.sections ?? {}, key)) key += ".";
  const system: SystemMessage = {
    role: "system", content: "", timestamp: 0, ...before,
    sections: { ...before?.sections, [key]: nudge },
    toolsAdded: state.tools.map(toToolDeclaration),
  };
  state.messages = [system, ...history];
  const temporaryPrompt = state.systemPrompt;
  return () => {
    const current = getCurrentSystemMessage(state.messages);
    if (current?.sections?.[key] === nudge) {
      // Pi replay produces a fresh section map. Keep concurrent section changes.
      delete current.sections[key];
      state.messages = withSystem(state.messages, current);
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
export function replaceTools(state: AgentState, tools: AgentState["tools"], prompt?: string): void {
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
  const current = getCurrentSystemMessage(state.messages);
  const declarations = tools.map(toToolDeclaration);
  const system = current
    ? { ...current, toolsAdded: declarations }
    : createInitialSystemMessage(undefined, declarations);
  return withSystem(history, system);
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
