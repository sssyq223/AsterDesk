import i18n from "i18next";
import { useMemo, useSyncExternalStore } from "react";
import type { TeamConversation } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { createLatestRequestGate, loadLatestTeam } from "./team-conversation-actions";

const feeds = new Map<string, ReturnType<typeof createFeed>>();

function createFeed(id: string) {
  let team: TeamConversation | null = null;
  const gate = createLatestRequestGate();
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const reload = () => loadLatestTeam(gate, async () => {
    const { team: result } = await api.getTeamConversation(id);
    if (!result || result.id !== id) throw new Error("Team conversation unavailable");
    while (result.entries.length && result.entries.length % 100 === 0 && listeners.size) {
      const page = await api.getTeamConversation(id, result.entries.length);
      if (!page.team?.entries.length) break;
      result.entries.push(...page.team.entries);
    }
    return result;
  }, result => {
    team = result;
    listeners.forEach(listener => listener());
  }, () => useAppStore.getState().showToast(i18n.t("teamConversation.loadFailed"), { variant: "error" }));
  const refresh = () => { void reload().catch(() => undefined); };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      const offSessions = api.onSessionsChanged(refresh);
      const offAgent = api.onAgentEvent(({ sessionId, event }) => {
        if (id !== sessionId && !team?.members.some(m => m.sessionId === sessionId)) return;
        if (["agent_start", "agent_end", "tool_start", "tool_end", "message_end"].includes(event.type)) refresh();
      });
      stop = () => { offSessions(); offAgent(); };
      refresh();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      stop?.();
      gate.invalidate();
      feeds.delete(id);
    };
  };
  const feed = { subscribe, snapshot: () => team, reload };
  return feed;
}

const inactive = { subscribe: () => () => undefined, snapshot: () => null, reload: async () => null };

export function useTeamConversation(id?: string) {
  const feed = useMemo(() => !id ? inactive : {
    subscribe(listener: () => void) {
      const active = feeds.get(id) ?? createFeed(id);
      feeds.set(id, active);
      return active.subscribe(listener);
    },
    snapshot: () => feeds.get(id)?.snapshot() ?? null,
    reload: () => feeds.get(id)?.reload() ?? Promise.resolve(null),
  }, [id]);
  return { team: useSyncExternalStore(feed.subscribe, feed.snapshot), reload: feed.reload };
}
