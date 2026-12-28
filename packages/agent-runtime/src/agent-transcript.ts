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

export function replaceHistory(state: AgentState, messages: AgentMessage[]): void {
  state.messages = requestMessages({ messages, tools: state.tools }, state.systemPrompt);
}

export function replacePrompt(state: AgentState, prompt: string): void {
  state.messages = requestMessages(state, prompt);
}

/** Pi stores executable tools separately from the declarations in its transcript.
 * Project before publishing either list, including when only the tool set changed. */
export function replaceTools(state: AgentState, tools: AgentState["tools"], prompt?: string): void {
  const current = prompt === undefined ? getCurrentSystemMessage(state.messages) : undefined;
  const declarations = tools.map(toToolDeclaration);
  const system = current
    ? { ...current, toolsAdded: declarations }
    : createInitialSystemMessage(prompt, declarations);
  install(state, tools, withSystem(state.messages, system));
}

/** Restore the provider projection and return a turn-local snapshot for Pi's loop. */
export function restoreAgentContext(
  state: AgentState,
  history: AgentMessage[],
  tools: AgentState["tools"],
): AgentContext {
  const messages = requestMessages({ messages: history, tools }, state.systemPrompt);
  install(state, tools, messages);
  return { messages: messages.slice(), tools: tools.slice() };
}

function install(state: AgentState, tools: AgentState["tools"], messages: AgentMessage[]): void {
  state.tools = tools;
  state.messages = messages;
}
