import type { BrowserHost } from "./browser-host";
import type { PluginViewHost } from "./plugin-view-host";

/** Private first-party chrome control; tool payloads cannot choose or manufacture a handoff. */
export function createBrowserTabHandoff(
  views: Pick<PluginViewHost, "isVisibleViewSender">,
  host: Pick<BrowserHost, "setChromeAgentAccess">,
) {
  return (senderId: number | undefined, input?: Record<string, unknown>): { ok: boolean } => {
    if (!views.isVisibleViewSender(senderId, "pi.browser", "browser")) return { ok: false };
    return host.setChromeAgentAccess(input);
  };
}

/** Sender-checked readback for the visible first-party browser chrome. */
export function createBrowserTabAccessReader(
  views: Pick<PluginViewHost, "isVisibleViewSender">,
  host: Pick<BrowserHost, "getAgentAccessForChrome">,
) {
  return (senderId: number | undefined, input?: Record<string, unknown>) =>
    views.isVisibleViewSender(senderId, "pi.browser", "browser")
      ? host.getAgentAccessForChrome(input)
      : { ok: false };
}
