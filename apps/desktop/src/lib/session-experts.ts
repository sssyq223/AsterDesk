import type { SessionSummary } from "@asterdesk/shared";
import { api } from "./api";
import { isKnownAssistantSessionId } from "./assistant-presentation";

/** Preload advertises the local desktop channels; never probe via a remote bridge. */
export function canUseSessionExperts(): boolean {
  const bridge = typeof window !== "undefined" && window.piDesktop;
  return Boolean(bridge && ["darwin", "win32", "linux"].includes(bridge.platform)
    && bridge.channels?.invoke?.sessionExpertCreate);
}

export function isLocalExpertSession(session: SessionSummary): boolean {
  return (session.source ?? "desktop") === "desktop" && !session.id.startsWith("remote:")
    && !session.id.startsWith("native-pi:") && !isKnownAssistantSessionId(session.id);
}

/** A failed lookup must never turn a plain chat into an expert chat. */
export async function isUnboundSession(id: string): Promise<boolean> {
  try {
    return (await api.resolveSessionExpert(id)).status === "unbound";
  } catch (error) {
    console.warn("Could not check empty session expert binding", error);
    return false;
  }
}
