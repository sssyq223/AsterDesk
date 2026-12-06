import { assistantErrorNeedsSettings } from "@asterdesk/shared";
import type { SettingsTabId } from "./settings-search";

/**
 * Both error surfaces resolve the owning settings page. Neither replays the
 * prompt: replaying it truncated the transcript from the last user message,
 * which erased a whole session when the failed turn was its only one. A
 * failed turn is now continued by the user's own next message.
 */
export function assistantErrorRecovery(
  code: string | null | undefined,
): { settingsTab?: SettingsTabId } {
  const settingsTab = code && assistantErrorNeedsSettings(code)
    ? code === "NETWORK_CONFIGURATION_ERROR" ? "general" : "agent"
    : undefined;
  return { settingsTab };
}
