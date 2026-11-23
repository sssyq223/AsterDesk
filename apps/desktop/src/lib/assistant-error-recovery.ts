import { assistantErrorNeedsSettings } from "@asterdesk/shared";
import type { SettingsTabId } from "./settings-search";

/** Both error surfaces use the existing settings and manual retry actions. */
export function assistantErrorRecovery(
  code: string | null | undefined,
  retriable: boolean | null | undefined,
  isRunning: boolean,
): { settingsTab?: SettingsTabId; canRetry: boolean } {
  const settingsTab = code && assistantErrorNeedsSettings(code)
    ? code === "NETWORK_CONFIGURATION_ERROR" ? "general" : "agent"
    : undefined;
  return { settingsTab, canRetry: retriable === true && !settingsTab && !isRunning };
}
