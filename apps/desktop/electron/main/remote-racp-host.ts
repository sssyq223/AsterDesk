import { createHostOperations, type HostRpc } from "@asterdesk/host-runtime";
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

export function bridgeOperations(bridge: AgentHostBridge, revokeDevice: (deviceId: string) => Promise<boolean>) {
  return {
    ...createHostOperations({
      getHost: bridge.getHost as () => HostRpc | null,
      runtime: {
        isBusy: bridge.isSessionBusy ?? (() => false),
        compact: (sessionId) => bridge.invoke(bridge.channels.agentCompact, [{ sessionId }]) as Promise<{ accepted: boolean }>,
      },
      removeProjectPath: (path) => bridge.invoke(bridge.channels.projectRemove, [{ path }]) as Promise<{ removed?: boolean; sessionsRemoved?: number }>,
      revokeDevice,
    }),
    sidebar: { get: readSidebarSnapshot },
    models: { list: () => listRemoteModels(bridge) },
    prompts: {
      enhance: (request: PromptEnhancementRequest) =>
        bridge.invoke(bridge.channels.promptEnhance, [request]) as Promise<PromptEnhancementResponse>,
    },
  };
}
