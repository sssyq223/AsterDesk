import { createHostOperations, type HostRpc } from "@asterdesk/host-runtime";
import { remoteAssistant } from "./remote-assistant";
import { IPC } from "@asterdesk/shared";
import { createRemoteAttachmentPreviews } from "./remote-attachment-previews";
import { installMobilePerformanceDiagnostics, measureMobileOperation } from "./mobile-performance-diagnostics";
import type { AppSettings, ModelBinding, PromptEnhancementRequest, PromptEnhancementResponse, RacpModelSummary } from "@asterdesk/shared";

import { readSidebarSnapshot } from "./sidebar-snapshot";
import type { AgentHostBridge } from "./agent-host-bridge";
import { listReadyPluginModels } from "./plugin-agent-complete";

type ListedProvider = {
  id: string;
  name: string;
  oauthAccountLabel?: string;
  models?: ModelBinding[];
  contextWindow?: number;
};

export async function listRemoteModels(bridge: AgentHostBridge): Promise<RacpModelSummary[]> {
  const host = bridge.getHost();
  if (!host) return [];
  const [{ providers = [] }, settings] = await Promise.all([
    host.call<{ providers: ListedProvider[] }>("providers.list", { includeDisabled: false }),
    host.call<AppSettings>("settings.get"),
  ]);
  return listReadyPluginModels(providers, settings).map((model) => {
    const provider = providers.find((item) => item.id === model.providerId);
    const binding = provider?.models?.find((item) => item.id === model.modelId);
    return {
      providerId: model.providerId,
      providerName: provider?.oauthAccountLabel?.trim() || model.providerName,
      modelId: model.modelId,
      label: binding?.alias?.trim() || model.modelId,
      contextWindow: binding?.contextWindow || provider?.contextWindow || 128_000,
      supportsVision: binding?.supportsImages ?? false,
      supportsReasoning: model.supportsReasoning,
      thinkingLevels: [...model.thinkingLevels],
      isDefault: model.isDefault === true,
    };
  });
}

export function bridgeOperations(bridge: AgentHostBridge, revokeDevice: (deviceId: string) => Promise<boolean>, dataDir?: string) {
  void installMobilePerformanceDiagnostics().catch(() => undefined);
  const measuredHosts = new WeakMap<HostRpc, HostRpc>();
  const getHost = (): HostRpc | null => {
    const host = bridge.getHost();
    if (!host) return null;
    const existing = measuredHosts.get(host);
    if (existing) return existing;
    const measured: HostRpc = { call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
      return measureMobileOperation(method, () => host.call<T>(method, params), typeof params?.id === "string" ? params.id : undefined);
    } };
    measuredHosts.set(host, measured);
    return measured;
  };
  const hostOps = createHostOperations({
    getHost,
    ...(dataDir !== undefined ? { dataDir } : {}),
    runtime: {
      isBusy: bridge.isSessionBusy ?? (() => false),
      compact: (sessionId) => bridge.invoke(bridge.channels.agentCompact, [{ sessionId }]) as Promise<{ accepted: boolean }>,
    },
    retryNow: (sessionId) => bridge.invoke(IPC.invoke.agentRetryNow, [{ sessionId }]) as Promise<{ requested: boolean }>,
    removeProjectPath: (path) => bridge.invoke(bridge.channels.projectRemove, [{ path }]) as Promise<{ removed?: boolean; sessionsRemoved?: number }>,
    revokeDevice,
  });
  return {
    ...(bridge.assistantController ? {
      assistant: remoteAssistant(bridge.assistantController, getHost, {
        isSessionBusy: (sessionId) => bridge.isSessionBusy?.(sessionId) ?? false,
        onAssistantChanged: () => {
          bridge.notifySessionsChanged("remote.assistant.changed");
          bridge.publishHostChange("assistant");
        },
        onSessionConfigured: (sessionId) => {
          void bridge.publishSessionChange("session.changed", sessionId);
          bridge.notifySessionsChanged("remote.assistant.config");
          bridge.publishHostChange("assistant");
        },
      }),
    } : {}),
    ...hostOps,
    sessions: {
      ...hostOps.sessions,
      create: async (...args: Parameters<typeof hostOps.sessions.create>) => {
        const summary = await hostOps.sessions.create(...args);
        bridge.notifySessionsChanged("remote.session.created");
        return summary;
      },
      configure: async (...args: Parameters<typeof hostOps.sessions.configure>) => {
        const summary = await hostOps.sessions.configure(...args);
        bridge.notifySessionsChanged("remote.session.changed");
        return summary;
      },
      fork: async (...args: Parameters<typeof hostOps.sessions.fork>) => {
        const summary = await hostOps.sessions.fork(...args);
        bridge.notifySessionsChanged("remote.session.created");
        return summary;
      },
      rename: async (...args: Parameters<typeof hostOps.sessions.rename>) => {
        await hostOps.sessions.rename(...args);
        bridge.notifySessionsChanged("remote.session.changed");
      },
      delete: async (...args: Parameters<typeof hostOps.sessions.delete>) => {
        await hostOps.sessions.delete(...args);
        bridge.notifySessionsChanged("remote.session.deleted");
      },
    },
    attachmentPreviews: createRemoteAttachmentPreviews({
      getHost,
      readImage: input => measureMobileOperation("attachment.read", () => bridge.invoke(IPC.invoke.fsReadImageDataUrl, [input]) as Promise<{kind: string; dataUrl?: string}>),
      resize: dataUrl => measureMobileOperation("attachment.resize", async () => {
        const { nativeImage } = await import("electron");
        const image = nativeImage.createFromDataURL(dataUrl);
        if (image.isEmpty()) throw new Error("Image could not be decoded");
        const size = image.getSize();
        for (const edge of [1600, 1200, 900, 640, 400]) {
          const ratio = Math.min(1, edge / Math.max(size.width, size.height));
          const resized = image.resize({width: Math.max(1, Math.round(size.width * ratio)),height: Math.max(1, Math.round(size.height * ratio))});
          const preview = 'data:image/jpeg;base64,' + resized.toJPEG(80).toString('base64');
          if (preview.length <= 192 * 1024) return preview;
        }
        throw new Error("Image preview exceeds size limit");
      }),
    }),
    sidebar: { get: readSidebarSnapshot },
    models: { list: () => listRemoteModels(bridge) },
    appearance: {
      get: async () => {
        const host = bridge.getHost();
        if (!host) return null;
        const settings = await host.call<AppSettings>("settings.get");
        return {
          theme: settings?.theme,
          userMessageColor: settings?.userMessageColor,
          shellColor: settings?.shellColor,
        };
      },
    },
    prompts: {
      enhance: (request: PromptEnhancementRequest) =>
        bridge.invoke(bridge.channels.promptEnhance, [request]) as Promise<PromptEnhancementResponse>,
    },
  };
}
