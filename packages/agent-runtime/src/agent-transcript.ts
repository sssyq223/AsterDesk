import type { AgentContext, AgentMessage, AgentState } from "@earendil-works/pi-agent-core";
import { createInitialSystemMessage, toToolDeclaration } from "@earendil-works/pi-ai";

/** Keep prompt and executable tool declarations out of persisted history. */
export function requestMessages(
  context: AgentContext,
  prompt: string,
): AgentMessage[] {
  const system = createInitialSystemMessage(prompt, context.tools?.map(toToolDeclaration));
  const history = context.messages.filter(message => message.role !== "system");
  return system ? [system, ...history] : history;
}

export function replaceHistory(state: AgentState, messages: AgentMessage[]): void {
  state.messages = requestMessages({ messages, tools: state.tools }, state.systemPrompt);
}

export function replacePrompt(state: AgentState, prompt: string): void {
  state.messages = requestMessages(state, prompt);
}
