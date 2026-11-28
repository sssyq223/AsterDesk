import type { AgentEvent } from "./types/agent.js";
import type { AgentActivity } from "./types/sessions.js";

export const PROVIDER_RETRY_DELAY_MS = 5_000;
/** Consecutive failures allowed for one provider request before manual retry. */
export const PROVIDER_RETRY_MAX_RETRIES = 20;

/** Normal provider waiting excludes retries, which retain their reconnect indicator. */
export function providerWaitingState(activity: AgentActivity | undefined): { since: number } | null {
  return activity?.phase === "waiting-model" && !activity.retryAttempt ? { since: activity.since } : null;
}

/** The two provider retry phases share one transient reconnect indicator. */
export type ProviderReconnectState = { attempt: number; since: number };

export function providerReconnectState(activity: AgentActivity | undefined): ProviderReconnectState | undefined {
  const attempt = activity?.phase === "retrying" ? activity.attempt
    : activity?.phase === "waiting-model" ? activity.retryAttempt : undefined;
  return typeof attempt === "number" && Number.isInteger(attempt) && attempt > 0 &&
    activity && Number.isFinite(activity.since)
    ? { attempt, since: activity.since } : undefined;
}

/** Identity frames and old attempt/tool output do not establish a resumed response. */
export function providerOutputClearsReconnect(event: AgentEvent | undefined, since: number, occurredAt: number): boolean {
  if (!event || occurredAt < since || !["message_start", "message_update", "message_end"].includes(event.type)) return false;
  if (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end") return false;
  return event.message.role === "assistant" && Boolean(event.message.content?.trim() || event.message.thinking?.trim() ||
    (event.type === "message_update" && (event.deltaText?.trim() || event.deltaThinking?.trim())));
}
