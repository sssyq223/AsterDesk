import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import { composerModelsForProvider, thinkingLevelDisplayName } from "../lib/composer-models";
import { resolveComposerThinkingProvider } from "../lib/session-thinking";
import { thinkingProviderForModel } from "../features/chat/composer/model";
import { ComposerModelPicker } from "../features/chat/composer/ComposerModelPicker";
import { useComposerModelMenu } from "../features/chat/composer/hooks/useComposerModelMenu";

/** The shared picker always writes to this child, never the visible parent. */
export function SideAskModelControls({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const session = useAppStore((state) => state.sessions.find((row) => row.id === sessionId));
  const providers = useAppStore((state) => state.providers);
  const catalogs = useAppStore((state) => state.providerModels);
  const switching = useAppStore((state) => state.agentStatuses[sessionId]?.modelSwitch);
  const provider = providers.find((row) => row.id === session?.providerId);
  const thinkingProvider = resolveComposerThinkingProvider({
    provider,
    modelId: session?.modelId,
    activeSession: session,
    catalogThinkingProvider: thinkingProviderForModel(
      provider, session?.modelId, provider ? catalogs[provider.id] : undefined,
    ),
  });
  const thinkingLevel = session?.thinkingLevel ?? "off";
  const controller = useComposerModelMenu({
    mode: session?.mode ?? "agent",
    activeSessionId: sessionId,
    provider,
    modelId: session?.modelId,
    thinkingProvider,
    thinkingLevel,
    controlsBlocked: !session,
  });
  if (!session) return null;
  const modelLabel = provider
    ? composerModelsForProvider(provider, catalogs[provider.id])
        .find((model) => model.modelId === session.modelId)?.displayName
    : undefined;
  return (
    <div className="sideask-model-controls">
      <ComposerModelPicker
        t={t}
        controller={controller}
        modelLabel={modelLabel || session.modelId || t("chat.model")}
        thinkingLabel={thinkingLevelDisplayName(thinkingLevel, t)}
        thinkingLevel={thinkingLevel}
        selectedProviderId={session.providerId}
        selectedModelId={session.modelId}
        controlsBlocked={false}
        onCloseOtherMenus={() => {}}
      />
      {switching ? (
        <small role="status">
          {t(switching.state === "failed" ? "chat.modelSwitchFailed" : "chat.modelSwitchQueued")}
        </small>
      ) : null}
    </div>
  );
}
