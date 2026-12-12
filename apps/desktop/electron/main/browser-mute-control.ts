import type { BrowserHost } from "./browser-host";
import type { PluginViewHost } from "./plugin-view-host";

/** User chrome control, deliberately separate from agent browser automation. */
export function createBrowserMuteControl(
  views: Pick<PluginViewHost, "isVisibleViewSender">,
  host: Pick<BrowserHost, "setChromeAudioMuted">,
) {
  return (senderId: number | undefined, input?: Record<string, unknown>): { ok: boolean } => {
    if (!views.isVisibleViewSender(senderId, "pi.browser", "browser")) return { ok: false };
    return host.setChromeAudioMuted(input);
  };
}
