import i18n from "i18next";
import type {
  AskToolResolution,
  PlanResolveRequest,
} from "@asterdesk/shared";
import { api } from "../../lib/api";
import { pluginWorkPanelTab } from "../../lib/work-panel-tabs";
import {
  PLUGIN_VIEW_PAGE,
  pruneNavStack,
  resolveStep,
  sameNavEntry,
} from "../../lib/plugin-page-routing";
import {
  headAsk,
  removeAsk,
} from "../../lib/pending-asks";
import {
  headPermission,
  removePermission,
} from "../../lib/pending-permissions";
import type { AppState, ToastOptions } from "../app-state";
import type { InteractionRuntime } from "../runtime/interaction-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

const PLAN_APPROVAL_TIMEOUT = "PLAN_APPROVAL_TIMEOUT";
const TOAST_DURATION_MS = 4000;
const TOAST_ERROR_DURATION_MS = 8000;
const TOAST_STACK_LIMIT = 4;

export type InteractionSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  interactionRuntime: InteractionRuntime;
};

export function createInteractionSlice({
  get,
  set,
  runtime,
  interactionRuntime,
}: InteractionSliceDependencies): Pick<
  AppState,
  | "setPage"
  | "openPluginPage"
  | "dropStalePluginPages"
  | "setSettingsTab"
  | "setSettingsAnchor"
  | "canNavBack"
  | "canNavForward"
  | "navBack"
  | "navForward"
  | "resolvePermission"
  | "resolveAsk"
  | "resolvePlan"
  | "showToast"
  | "dismissToast"
> {
  const isLivePluginPage = (ref: string) =>
    get().pluginViews.some((view) => view.ref === ref && view.placement === "sidebar");

  const showPage = (page: AppState["page"], pluginViewRef: string | null, record: boolean) => {
    runtime.beginNavigationIntent();
    set((state) => {
      // Legacy search/onboarding/menu destinations now live inside Settings.
      const destination = page === "plugins"
        ? { page: "settings" as const, settingsTab: "plugins" as const, settingsAnchor: null, pluginViewRef }
        : { page, pluginViewRef };
      if (!record) return destination;
      const entry = {
        page: destination.page,
        ...(destination.page === "settings"
          ? { settingsTab: destination.settingsTab ?? state.settingsTab }
          : {}),
        sessionId: page === "chat" ? state.activeSessionId : undefined,
        ...(pluginViewRef ? { pluginViewRef } : {}),
      };
      const stack = state.navStack.slice(0, state.navIndex + 1);
      const same = sameNavEntry(stack[stack.length - 1], entry);
      const nextStack = same ? stack : [...stack, entry].slice(-50);
      return { ...destination, navStack: nextStack, navIndex: nextStack.length - 1 };
    });
  };

  const nextIndex = (direction: -1 | 1) => {
    const { navStack, navIndex } = get();
    return resolveStep(navStack, navIndex, direction, isLivePluginPage);
  };

  const step = (direction: -1 | 1) => {
    const index = nextIndex(direction);
    if (index === null) return;
    const intent = runtime.beginNavigationIntent();
    const entry = get().navStack[index];
    set({
      navIndex: index,
      pluginViewRef: entry.page === PLUGIN_VIEW_PAGE ? entry.pluginViewRef ?? null : null,
      ...(entry.page === "plugins"
        ? { page: "settings", settingsTab: "plugins", settingsAnchor: null }
        : entry.page === "settings" && entry.settingsTab
          ? { page: "settings", settingsTab: entry.settingsTab, settingsAnchor: null }
          : { page: entry.page }),
    });
    if (entry.page === "chat" && entry.sessionId) {
      void get().selectSession(entry.sessionId, { record: false, navigationIntent: intent });
    }
  };

  return {
    setPage: (page, opts) => {
      const ref = page === PLUGIN_VIEW_PAGE ? get().pluginViewRef : null;
      const invalid = page === PLUGIN_VIEW_PAGE && (!ref || !isLivePluginPage(ref));
      showPage(invalid ? "chat" : page, invalid ? null : ref, opts?.record !== false);
    },
    openPluginPage: (ref) => {
      const view = get().pluginViews.find(item => item.ref === ref);
      const dock = view && (view.placement !== "sidebar" && view.sidebarEntry === true ? view :
        view.placement === "sidebar" && view.dockTarget ? get().pluginViews.find(item =>
          item.pluginId === view.pluginId && item.viewId === view.dockTarget && item.placement !== "sidebar") : null);
      if (dock) {
        showPage("chat", null, true);
        get().openWorkPanelTab(pluginWorkPanelTab(dock.pluginId, dock.viewId));
      } else if (ref && isLivePluginPage(ref)) showPage(PLUGIN_VIEW_PAGE, ref, true);
    },
    dropStalePluginPages: (liveRefs) => {
      const state = get();
      const onStalePage = state.page === PLUGIN_VIEW_PAGE &&
        (!state.pluginViewRef || !liveRefs.has(state.pluginViewRef));
      const pruned = pruneNavStack(state.navStack, state.navIndex, (ref) => liveRefs.has(ref), {
        page: "chat",
        sessionId: state.activeSessionId,
      });
      const unchanged = pruned.index === state.navIndex && pruned.stack.length === state.navStack.length &&
        pruned.stack.every((entry, index) => entry === state.navStack[index]);
      if (!onStalePage && unchanged) return;
      set({
        navStack: pruned.stack,
        navIndex: pruned.index,
        ...(onStalePage ? { page: "chat" as const, pluginViewRef: null } : {}),
      });
    },
    setSettingsTab: (settingsTab) => {
      // Record the selected destination, not the previously active settings tab.
      set({ settingsTab });
      get().setPage("settings");
    },
    setSettingsAnchor: (settingsAnchor) => set({ settingsAnchor }),
    canNavBack: () => nextIndex(-1) !== null,
    canNavForward: () => nextIndex(1) !== null,
    navBack: () => step(-1),
    navForward: () => step(1),

    resolvePermission: async (sessionId, requestId, decision) => {
      const permission = headPermission(get().pendingPermissions, sessionId);
      if (!permission || permission.requestId !== requestId) return;
      try {
        await api.resolvePermission({ requestId, decision });
      } finally {
        set((state) => ({
          pendingPermissions: removePermission(
            state.pendingPermissions,
            sessionId,
            requestId,
          ),
        }));
      }
    },

    resolveAsk: async (sessionId, resolution: AskToolResolution) => {
      const ask = headAsk(get().pendingAsks, sessionId);
      if (!ask || ask.requestId !== resolution.requestId) return;
      // A transport failure is retryable: retain both the pending request and its draft.
      await api.resolveAskTool(resolution);
      set((state) => headAsk(state.pendingAsks, sessionId) === ask ? ({
        pendingAsks: removeAsk(state.pendingAsks, sessionId, resolution.requestId),
      }) : {}); // A late completion cannot remove a replacement with a reused ID.
    },

    resolvePlan: async (resolution: PlanResolveRequest) => {
      const activeRequest = interactionRuntime.planResolutionRequests.get(
        resolution.proposalId,
      );
      if (activeRequest) return activeRequest;
      const pending = get().pendingPlans[resolution.sessionId];
      if (
        !pending ||
        pending.status !== "pending" ||
        pending.id !== resolution.proposalId
      ) {
        throw new Error(i18n.t("errors.planApprovalUnavailable"));
      }
      const request = (async () => {
        try {
          const result = await api.resolvePlan(resolution);
          get().handlePlansChanged({
            sessionId: resolution.sessionId,
            state: result.state,
            proposal: result.proposal,
            proposalId: result.proposal.id,
            action: result.action,
            targetPermissionMode: result.targetPermissionMode,
          });
          return result;
        } catch (error) {
          if ((error as { code?: unknown })?.code === PLAN_APPROVAL_TIMEOUT) {
            await get().restorePendingPlan(resolution.sessionId);
          }
          throw error;
        }
      })();
      interactionRuntime.planResolutionRequests.set(
        resolution.proposalId,
        request,
      );
      try {
        return await request;
      } finally {
        if (
          interactionRuntime.planResolutionRequests.get(resolution.proposalId) ===
          request
        ) {
          interactionRuntime.planResolutionRequests.delete(resolution.proposalId);
        }
      }
    },

    showToast: (message, options) => {
      const variant = options?.variant ?? "info";
      const duration =
        options?.duration ??
        (variant === "error" ? TOAST_ERROR_DURATION_MS : TOAST_DURATION_MS);
      set((state) => {
        const kept = state.toasts.filter(
          (item) => options?.notificationId
            ? item.notificationId !== options.notificationId &&
              !(item.notificationId !== undefined && item.message === message && item.variant === variant)
            : options?.watchSessionId
              ? item.watchSessionId !== options.watchSessionId
              : item.notificationId !== undefined || item.message !== message || item.variant !== variant,
        );
        const next = [
          ...kept,
          {
            id: interactionRuntime.nextToastId(),
            message,
            variant,
            duration,
            notificationId: options?.notificationId,
            actions: options?.actions,
            watchSessionId: options?.watchSessionId,
          },
        ];
        return { toasts: next.slice(-TOAST_STACK_LIMIT) };
      });
    },
    dismissToast: (id) =>
      set((state) => ({
        toasts: state.toasts.filter((item) => item.id !== id),
      })),
  };
}
