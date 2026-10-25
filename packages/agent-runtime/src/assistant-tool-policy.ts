/** Trusted runtime policy, never a model-supplied permission grant. */
export const ASSISTANT_MANAGEMENT_TOOLS = ["AssistantStatus", "AssistantProposeTask"] as const;
export function assistantToolAllowed(name: string): boolean {
  return (ASSISTANT_MANAGEMENT_TOOLS as readonly string[]).includes(name);
}
export function restrictAssistantTools<T extends { name: string }>(tools: T[], coordinator: boolean): T[] {
  return coordinator ? tools.filter(tool => assistantToolAllowed(tool.name)) : tools;
}
