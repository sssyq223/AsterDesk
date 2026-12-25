import { useEffect, useRef, useState } from "react";
import type { ContextCardGroup, PluginSummary } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import { onContextCardsChanged, readContextCards, runContextCardAction } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { isContextCardPlugin, selectContextCardSession } from "./context-card-session";

type Snapshot = {
  catalog: readonly PluginSummary[];
  groups: ContextCardGroup[];
  busy: boolean;
  failed?: boolean;
};

type Controls = {
  retry(): void;
  run(group: ContextCardGroup, itemId?: string): Promise<void>;
};

/** The caller keys this owner by session, project and language. Only one read owns action grants. */
export function useContextCards(sessionId: string, projectPath: string | undefined, catalog: readonly PluginSummary[]) {
  const { i18n } = useTranslation();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const controls = useRef<Controls | null>(null);
  useEffect(() => {
    const plugins = new Set(catalog.filter(plugin => isContextCardPlugin(plugin, projectPath)).map(plugin => plugin.id));
    let disposed = false;
    let revision = 0;
    let actionable: ContextCardGroup[] = [];
    let pending = false;
    const current = () => {
      if (disposed) return false;
      const state = useAppStore.getState();
      const session = selectContextCardSession(state);
      return state.plugins === catalog && session?.id === sessionId && session.projectPath === projectPath;
    };

    const refresh = async () => {
      if (!current() || pending) return;
      const request = ++revision;
      actionable = [];
      setSnapshot(previous => previous?.catalog === catalog ? { ...previous, busy: true } : undefined);
      // Coalesce synchronous invalidations and StrictMode's discarded mount.
      await Promise.resolve();
      if (!current() || request !== revision) return;
      try {
        const cards = await readContextCards(sessionId);
        if (!current() || request !== revision) return;
        actionable = cards.filter(group => plugins.has(group.pluginId) && group.items.length > 0);
        setSnapshot({ catalog, groups: actionable, busy: false });
      } catch {
        if (current() && request === revision) setSnapshot({ catalog, groups: [], busy: false, failed: true });
      }
    };

    const run = async (group: ContextCardGroup, itemId?: string) => {
      if (!current() || pending || !actionable.includes(group)) return;
      pending = true;
      setSnapshot({ catalog, groups: actionable, busy: true });
      try {
        await runContextCardAction(sessionId, group, itemId);
      } catch {
        if (current()) useAppStore.getState().showToast(i18n.t("chat.contextCard.actionFailed"), { variant: "error" });
      } finally {
        // Also covers change events received while the action held the generation.
        pending = false;
        void refresh();
      }
    };
    controls.current = { retry: refresh, run };
    const unsubscribe = onContextCardsChanged(payload => {
      if (payload.sessionId === sessionId) void refresh();
    });
    void refresh();
    return () => {
      disposed = true;
      controls.current = null;
      unsubscribe();
    };
  }, [sessionId, projectPath, catalog, i18n]);

  return {
    snapshot: snapshot?.catalog === catalog ? snapshot : undefined,
    retry: () => controls.current?.retry(),
    run: (group: ContextCardGroup, itemId?: string) => void controls.current?.run(group, itemId),
  };
}
