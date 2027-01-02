import { openMemoryConfirmation } from "../../lib/memory-notification";
import i18n from "i18next";
import { assistantIdentityIds } from "../../lib/sidebar-assistant-identity";
import { rememberAssistantSessionId, syncAssistantSessionIds } from "../../lib/assistant-presentation";
import { notifyAssistantChime } from "../../lib/assistant-chime";
import { unreadAssistantMessages } from "../../lib/notification-inbox";
import type {
  AppNotification,
  ModelInfo,
  ProviderPublic,
  SessionSummary,
} from "@asterdesk/shared";
import { api } from "../../lib/api";
import { latestSessionOutcomes } from "../../lib/sidebar-session-status";
import type { AppState } from "../app-state";
import type { CatalogRuntime } from "../runtime/catalog-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

export type CatalogSliceDependencies = StoreAccess & {
  catalogRuntime: CatalogRuntime;
  sessionRuntime: SessionRuntime;
  decorateSessions: (
    sessions: SessionSummary[],
    meta: AppState["sessionMeta"],
  ) => SessionSummary[];
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
};

export function createCatalogSlice({
  get,
  set,
  catalogRuntime,
  sessionRuntime,
  decorateSessions,
  withoutRecordKey,
}: CatalogSliceDependencies): Pick<
  AppState,
  | "refreshProviders"
  | "refreshAfterProviderRemoval"
  | "loadProviderModels"
  | "refreshPlugins"
  | "refreshPluginThemes"
  | "refreshPluginViews"
  | "refreshNotifications"
  | "receiveNotification"
  | "markNotificationRead"
  | "markAllNotificationsRead"
  | "clearNotifications"
  | "openNotification"
  | "openAssistantSession"
  | "acknowledgeSessionOutcome"
  | "acknowledgeVisibleSessionNotifications"
  | "acknowledgeVisibleAssistantReports"
> {
  // Presentation dedupe only; the existing notification inbox owns durable state.
  const seenReportIds = new Set<string>();
  const acknowledgingVisibleIds = new Set<string>();
  // One bounded revision fences list snapshots against newer requests and mutations.
  let notificationRevision = 0;
  let pluginViewRevision = 0;

  const visibleSessionId = (): string | null => {
    const state = get();
    if (state.page !== "chat" || !state.activeSessionId || state.selectingSessionId) return null;
    if (typeof document === "undefined" || document.visibilityState !== "visible" ||
      (typeof document.hasFocus === "function" && !document.hasFocus())) return null;
    return state.activeSessionId;
  };

  const acknowledgeVisible = async (notifications: AppNotification[]): Promise<void> => {
    const sessionId = visibleSessionId();
    if (!sessionId) return;
    // Snapshot only results already present when this view was acknowledged.
    const unread = notifications.filter(
      item => item.kind !== "memory.pending" && !item.readAt && item.sessionId === sessionId,
    );
    for (const item of unread) {
      if (visibleSessionId() !== sessionId) return;
      if (acknowledgingVisibleIds.has(item.id)) continue;
      acknowledgingVisibleIds.add(item.id);
      try {
        await get().markNotificationRead(item.id);
      } finally {
        acknowledgingVisibleIds.delete(item.id);
      }
    }
    set((state) => state.sessionOutcomes[sessionId] && !state.notifications.some(
      item => item.sessionId === sessionId && item.kind !== "memory.pending" && !item.readAt,
    ) ? { sessionOutcomes: withoutRecordKey(state.sessionOutcomes, sessionId) } : {});
  };
  // A deletion changes session capabilities and onboarding. Only reread
  // providers/settings if we would otherwise discard a pending full refresh.
  let fullRefreshPending = false;
  let removalRefresh: Promise<void> | undefined;
  let pendingRemoval: number | undefined;

  const refreshProviders = async () => {
    pendingRemoval = undefined;
    fullRefreshPending = true;
    const generation = catalogRuntime.beginProviderRefresh();
    const [providers, sessions, settings, onboarding] = await Promise.all([
      api.listProviders(),
      api.listSessions(),
      api.getSettings(),
      api.getOnboarding(),
    ]);
    if (generation !== catalogRuntime.providerGeneration()) return;
    fullRefreshPending = false;
    set((state) => ({
      providers: providers.providers,
      providerModels: {},
      sessions: decorateSessions(sessions.sessions, state.sessionMeta),
      settings,
      onboarding,
    }));
    if (get().ready) get().scanSessionAutoArchive({ runningSessionIds: sessions.runningSessionIds });
  };

  const drainRemovals = async () => {
    try {
      while (pendingRemoval !== undefined) {
        const generation = pendingRemoval;
        pendingRemoval = undefined;
        if (fullRefreshPending) {
          try {
            await refreshProviders();
          } catch (error) {
            if (pendingRemoval === undefined) throw error;
          }
          continue;
        }
        // Even a rejected read must not leave its sibling running alongside
        // the next batch. Reconcile the latest confirmed deletion only.
        const [sessions, onboarding] = await Promise.allSettled([
          api.listSessions(),
          api.getOnboarding(),
        ]);
        if (generation !== catalogRuntime.providerGeneration()) continue;
        if (sessions.status === "rejected") throw sessions.reason;
        if (onboarding.status === "rejected") throw onboarding.reason;
        set((state) => ({
          sessions: decorateSessions(sessions.value.sessions, state.sessionMeta),
          onboarding: onboarding.value,
        }));
      }
    } finally {
      removalRefresh = undefined;
    }
  };

  return {
    refreshProviders,

    refreshAfterProviderRemoval: (id) => {
      pendingRemoval = catalogRuntime.beginProviderRefresh();
      set((state) => ({
        providers: state.providers.filter(provider => provider.id !== id),
        providerModels: withoutRecordKey(state.providerModels, id),
      }));
      removalRefresh ??= drainRemovals();
      return removalRefresh;
    },

    loadProviderModels: async (providerId) => {
      const { refreshedProviderModels, providerModelLoads } = catalogRuntime;
      if (refreshedProviderModels.has(providerId)) return;
      const generation = catalogRuntime.providerGeneration();
      const existing = providerModelLoads.get(providerId);
      if (existing) {
        await existing;
        if (providerModelLoads.get(providerId) === existing) {
          providerModelLoads.delete(providerId);
        }
        if (!refreshedProviderModels.has(providerId)) {
          await get().loadProviderModels(providerId);
        }
        return;
      }

      const load = (async () => {
        let hydrated = (get().providerModels[providerId]?.length ?? 0) > 0;
        if (!hydrated) {
          try {
            const cached = await api.listProviderModels({
              providerId,
              source: "cache",
            });
            if (generation !== catalogRuntime.providerGeneration()) return;
            hydrated = cached.models.length > 0;
            set((state) => ({
              providerModels: {
                ...state.providerModels,
                [providerId]: cached.models,
              },
            }));
          } catch {
            // Continue to live discovery when the local cache is unavailable.
          }
        }

        try {
          const refreshed = await api.listProviderModels({
            providerId,
            source: "refresh",
          });
          if (generation !== catalogRuntime.providerGeneration()) return;
          if (
            (refreshed.source === "remote" || refreshed.source === "catalog") &&
            refreshed.models.length > 0
          ) {
            set((state) => ({
              providerModels: {
                ...state.providerModels,
                [providerId]: refreshed.models,
              },
            }));
          } else if (!hydrated && refreshed.models.length > 0) {
            set((state) => ({
              providerModels: {
                ...state.providerModels,
                [providerId]: refreshed.models,
              },
            }));
          }
        } catch {
          // Keep the cached catalog; the menu already has a usable fallback.
        } finally {
          if (generation === catalogRuntime.providerGeneration()) {
            refreshedProviderModels.add(providerId);
          }
        }
      })();
      providerModelLoads.set(providerId, load);
      try {
        await load;
      } finally {
        if (providerModelLoads.get(providerId) === load) {
          providerModelLoads.delete(providerId);
        }
      }
    },

    refreshPlugins: async () => {
      const existing = catalogRuntime.getPluginRefresh();
      if (existing) return existing;
      const load = (async () => {
        const plugins = await api.listPlugins();
        set({ plugins: plugins.plugins });
      })();
      catalogRuntime.setPluginRefresh(load);
      try {
        await load;
      } finally {
        if (catalogRuntime.getPluginRefresh() === load) {
          catalogRuntime.setPluginRefresh(null);
        }
      }
    },

    refreshPluginThemes: async () => {
      try {
        set({ pluginThemes: await api.listPluginThemes() });
      } catch {
        set({ pluginThemes: [] });
      }
    },

    refreshPluginViews: async () => {
      const revision = ++pluginViewRevision;
      const { activeProjectPath, pluginViews: previous } = get();
      let pluginViews: AppState["pluginViews"];
      try {
        pluginViews = await api.listPluginViews();
      } catch {
        pluginViews = [];
      }
      // Project changes invalidate the catalog even on a round trip to the same path.
      const current = get();
      if (revision !== pluginViewRevision || current.activeProjectPath !== activeProjectPath ||
          current.pluginViews !== previous) return;
      set({ pluginViews });
    },

    refreshNotifications: async () => {
      const revision = ++notificationRevision;
      const result = await api.listNotifications({ limit: 200 });
      if (revision !== notificationRevision) return;
      for (const item of result.notifications) {
        if (item.assistantReport) seenReportIds.add(item.id);
      }
      set((state) => ({
        notifications: result.notifications,
        unreadNotificationCount: result.unreadCount,
        sessionOutcomes: {
          ...state.sessionOutcomes,
          ...latestSessionOutcomes(result.notifications),
        },
      }));
    },

    receiveNotification: (notification: AppNotification) => {
      ++notificationRevision;
      const current = get();
      const previous = current.notifications.find((item) => item.id === notification.id);
      const viewingActiveSession = visibleSessionId() === notification.sessionId;
      const autoAckReport = Boolean(
        viewingActiveSession && notification.assistantReport && !notification.readAt,
      );
      const announceReport = notification.assistantReport && !notification.readAt &&
        !autoAckReport && !previous && !seenReportIds.has(notification.id);
      if (notification.assistantReport) {
        seenReportIds.add(notification.id);
        // A replay cannot undo an explicit acknowledgement.
        if (previous?.readAt && !notification.readAt) notification = { ...notification, readAt: previous.readAt };
      }
      set((state) => {
        const withoutCurrent = state.notifications.filter(
          (item) => item.id !== notification.id,
        );
        const notifications = [notification, ...withoutCurrent].slice(0, 200);
        return {
          notifications,
          sessionOutcomes: {
            ...state.sessionOutcomes,
            ...latestSessionOutcomes([notification]),
          },
          unreadNotificationCount: notifications.reduce(
            (count, item) => count + (item.readAt ? 0 : 1),
            0,
          ),
        };
      });
      if (autoAckReport) {
        void get().acknowledgeVisibleAssistantReports().catch(() => {
          console.warn("Visible notification acknowledgement failed");
        });
      }
      if (announceReport) {
        notifyAssistantChime("reply", { isViewingSession: false });
        get().showToast(i18n.t("notifications.assistantReport"), {
          notificationId: notification.id,
          duration: 0,
        });
      }
      return Boolean(announceReport);
    },

    markNotificationRead: async (id) => {
      const item = get().notifications.find((notification) => notification.id === id);
      if (!item || item.readAt) return;
      ++notificationRevision;
      const result = await api.markNotificationRead(id);
      if (result?.ok === false) throw new Error(i18n.t("notifications.actionFailed"));
      // Also fence refreshes started while the acknowledgement was in flight.
      ++notificationRevision;
      const readAt = new Date().toISOString();
      set((state) => ({
        notifications: state.notifications.map((notification) =>
          notification.id === id ? { ...notification, readAt } : notification,
        ),
        unreadNotificationCount: Math.max(0, state.unreadNotificationCount - (
          state.notifications.some((row) => row.id === id && !row.readAt) ? 1 : 0
        )),
      }));
    },

    markAllNotificationsRead: async () => {
      if (get().unreadNotificationCount === 0) return;
      ++notificationRevision;
      await api.markAllNotificationsRead();
      ++notificationRevision;
      const readAt = new Date().toISOString();
      set((state) => ({
        notifications: state.notifications.map((notification) =>
          notification.readAt ? notification : { ...notification, readAt },
        ),
        unreadNotificationCount: 0,
      }));
    },

    clearNotifications: async () => {
      ++notificationRevision;
      await api.clearNotifications();
      ++notificationRevision;
      set({ notifications: [], unreadNotificationCount: 0 });
    },

    openNotification: async (id) => {
      const intent = sessionRuntime.beginNavigationIntent();
      const notification = get().notifications.find((item) => item.id === id);
      if (!notification) return;
      if (!notification.assistantReport) await get().markNotificationRead(id);
      if (!sessionRuntime.navigationIntentIsCurrent(intent)) return;
      if (notification.kind === "memory.pending" && notification.memoryCandidateId) {
        openMemoryConfirmation(notification.sessionId, notification.memoryCandidateId);
        return;
      }
      await get().selectSession(notification.sessionId, {
        navigationIntent: intent,
        assistantReportIds: notification.assistantReport ? [id] : undefined,
      });
    },

    openAssistantSession: async () => {
      const intent = sessionRuntime.beginNavigationIntent();
      // Snapshot before either identity or transcript loading. New arrivals stay unread.
      const unreadAtOpen = get().notifications.filter((item) => !item.readAt &&
        (item.assistantReply || item.assistantReport));
      const source = await api.assistantOpen();
      if (!sessionRuntime.navigationIntentIsCurrent(intent)) return;
      rememberAssistantSessionId(source.sessionId);
      let unread: AppNotification[] = [];
      if (unreadAtOpen.length > 0) {
        if (unreadAtOpen.every((item) => item.sessionId === source.sessionId)) {
          unread = unreadAtOpen;
        } else {
          // Open already fences restarts and returns the registered identities.
          // Keep the snapshot fallback only for older Main/preload contracts.
          const identity = source.assistantSessionIds
            ? { primarySessionId: source.sessionId, sessions: source.assistantSessionIds.map(sessionId => ({ sessionId })) }
            : await api.assistantSnapshot();
          if (!sessionRuntime.navigationIntentIsCurrent(intent)) return;
          syncAssistantSessionIds(identity);
          unread = unreadAssistantMessages(unreadAtOpen, assistantIdentityIds(identity));
        }
      }
      const sessionId = unread[0]?.sessionId ?? source.sessionId;
      rememberAssistantSessionId(sessionId);
      await get().selectSession(sessionId, {
        navigationIntent: intent,
        assistantReportIds: unread.filter((item) => item.sessionId === sessionId && item.assistantReport).map((item) => item.id),
      });
      if (!sessionRuntime.navigationIntentIsCurrent(intent)) return;
      return source.sessionId;
    },

    acknowledgeSessionOutcome: async (sessionId) => {
      set((state) =>
        state.sessionOutcomes[sessionId]
          ? { sessionOutcomes: withoutRecordKey(state.sessionOutcomes, sessionId) }
          : {},
      );
      const unread = get().notifications.filter(
        (item) => item.sessionId === sessionId && !item.readAt && item.kind !== "memory.pending" && !item.assistantReport,
      );
      for (const item of unread) {
        await get().markNotificationRead(item.id);
      }
    },

    acknowledgeVisibleSessionNotifications: () => acknowledgeVisible(
      get().notifications.filter(item => !item.assistantReport),
    ),

    acknowledgeVisibleAssistantReports: () => acknowledgeVisible(
      get().notifications.filter(item => Boolean(item.assistantReport)),
    ),
  };
}
