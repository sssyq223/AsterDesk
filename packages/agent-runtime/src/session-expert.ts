import type { SessionExpertBinding } from "@asterdesk/shared";

export type SessionExpertPrompt = {
  binding: SessionExpertBinding;
  prompt: string;
};

/** A development plugin may edit a prompt without changing its version. */
export function sameExpert(a?: SessionExpertPrompt, b?: SessionExpertPrompt): boolean {
  if (!a || !b) return a === b;
  return a.binding.pluginId === b.binding.pluginId
    && a.binding.expertId === b.binding.expertId
    && a.binding.boundVersion === b.binding.boundVersion
    && a.prompt === b.prompt;
}
