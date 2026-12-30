import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionThinkingLevel } from "@asterdesk/shared";
import { useAppStore } from "../stores/app-store";
import { composerModelsForProvider, thinkingLevelDisplayName } from "../lib/composer-models";
import { resolveComposerThinkingProvider } from "../lib/session-thinking";
import { thinkingProviderForModel } from "../features/chat/composer/model";
import { ComposerModelPicker } from "../features/chat/composer/ComposerModelPicker";
import { useSideAskModelMenu } from "./useSideAskModelMenu";

type Props = {
  sessionId: string | null; parentSessionId: string; messageId: string; disabled?: boolean;
  ownsTab: () => boolean;
  onConfigure: (config: { providerId?: string; modelId?: string; thinkingLevel?: SessionThinkingLevel }) => Promise<void>;
};

/** Configuration belongs to the branch, including before its first prompt. */
export function SideAskModelControls({ sessionId, parentSessionId, messageId, disabled = false, onConfigure, ownsTab }: Props) {
  const { t } = useTranslation();
  const session = useAppStore(state => state.sessions.find(row => row.id === (sessionId ?? parentSessionId)));
  const providers = useAppStore(state => state.providers);
  const catalogs = useAppStore(state => state.providerModels);
  const switching = useAppStore(state => sessionId ? state.agentStatuses[sessionId]?.modelSwitch : undefined);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const owned = () => {
    const state = useAppStore.getState();
    const target = state.sideAskPanelTarget;
    return alive.current && ownsTab() && state.activeSessionId === parentSessionId && target?.sessionId === parentSessionId &&
      target.messageId === messageId && (target.childId ?? null) === sessionId;
  };
  const provider = providers.find(row => row.id === session?.providerId);
  const thinkingProvider = resolveComposerThinkingProvider({ provider, modelId: session?.modelId, activeSession: session,
    catalogThinkingProvider: thinkingProviderForModel(provider, session?.modelId, provider ? catalogs[provider.id] : undefined) });
  const thinkingLevel = session?.thinkingLevel ?? "off";
  const controller = useSideAskModelMenu({ provider, modelId: session?.modelId, thinkingProvider, thinkingLevel,
    blocked: !session || disabled, owned,
    configure: async config => { if (owned()) { setError(null); await onConfigure(config); } },
    onError: reason => { if (owned()) setError(reason instanceof Error ? reason.message : String(reason)); },
  });
  if (!session) return null;
  const modelLabel = provider ? composerModelsForProvider(provider, catalogs[provider.id])
    .find(model => model.modelId === session.modelId)?.displayName : undefined;
  return <div className="sideask-model-controls">
    <ComposerModelPicker t={t} sessionId={sessionId} controller={controller}
      modelLabel={modelLabel || session.modelId || t("chat.model")}
      thinkingLabel={thinkingLevelDisplayName(thinkingLevel, t)} thinkingLevel={thinkingLevel}
      selectedProviderId={session.providerId} selectedModelId={session.modelId}
      controlsBlocked={disabled} onCloseOtherMenus={() => {}} />
    {switching && <small role="status">{t(switching.state === "failed" ? "chat.modelSwitchFailed" : "chat.modelSwitchQueued")}</small>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
