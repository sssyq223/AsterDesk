import { useState } from "react";
import { useTranslation } from "react-i18next";
import { isSessionThinkingLevel, sessionThinkingMenuLevels } from "@asterdesk/shared";
import { useAppStore } from "../stores/app-store";
import {
  composerModelsForProvider,
  composerProviderDisplayName,
  thinkingLevelDisplayName,
} from "../lib/composer-models";
import { providerThinkingLevels, resolveComposerThinkingProvider } from "../lib/session-thinking";
import {
  thinkingLevelForProvider,
  thinkingProviderForModel,
} from "../features/chat/composer/model";

/** Every write carries this child's identity, including live next-request changes. */
export function SideAskModelControls({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const session = useAppStore((state) => state.sessions.find((row) => row.id === sessionId));
  const providers = useAppStore((state) => state.providers);
  const catalogs = useAppStore((state) => state.providerModels);
  const configure = useAppStore((state) => state.configureActiveSession);
  const showToast = useAppStore((state) => state.showToast);
  const switching = useAppStore((state) => state.agentStatuses[sessionId]?.modelSwitch);
  const [saving, setSaving] = useState(false);
  if (!session) return null;
  const provider = providers.find((row) => row.id === session.providerId);
  const thinkingProvider = resolveComposerThinkingProvider({
    provider,
    modelId: session.modelId,
    activeSession: session,
    catalogThinkingProvider: thinkingProviderForModel(
      provider,
      session.modelId,
      provider ? catalogs[provider.id] : undefined,
    ),
  });
  const levels = sessionThinkingMenuLevels(providerThinkingLevels(thinkingProvider));
  const groups = providers
    .filter((row) => row.enabled && (row.hasSecret || row.authKind === "none"))
    .map((row) => ({ provider: row, models: composerModelsForProvider(row, catalogs[row.id]) }));
  const choices = groups.flatMap((group) => group.models);
  const selected = choices.findIndex(
    (row) => row.providerId === session.providerId && row.modelId === session.modelId,
  );
  const save = async (
    providerId: string | undefined,
    modelId: string | undefined,
    thinkingLevel: typeof session.thinkingLevel,
  ) => {
    setSaving(true);
    try {
      await configure({ mode: session.mode, providerId, modelId, thinkingLevel }, sessionId);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="sideask-model-controls">
      <label>
        {t("chat.sideAskModel")}
        <select
          aria-label={t("chat.sideAskModel")}
          value={selected}
          disabled={saving}
          onChange={(event) => {
            const choice = choices[Number(event.target.value)];
            if (!choice) return;
            const next = providers.find((row) => row.id === choice.providerId);
            const capabilities = thinkingProviderForModel(
              next,
              choice.modelId,
              catalogs[choice.providerId],
            );
            void save(
              choice.providerId,
              choice.modelId,
              thinkingLevelForProvider(capabilities, session.thinkingLevel ?? "off"),
            );
          }}
        >
          {selected < 0 ? (
            <option value={-1}>{session.modelId || t("chat.sideAskModel")}</option>
          ) : null}
          {groups.map((group) => (
            <optgroup key={group.provider.id} label={composerProviderDisplayName(group.provider)}>
              {group.models.map((row) => (
                <option key={row.modelId} value={choices.indexOf(row)}>
                  {row.displayName}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <label>
        {t("chat.sideAskThinking")}
        <select
          aria-label={t("chat.sideAskThinking")}
          disabled={saving || !session.providerId || !session.modelId}
          value={session.thinkingLevel ?? "off"}
          onChange={(event) => {
            const level = event.target.value;
            if (isSessionThinkingLevel(level))
              void save(session.providerId, session.modelId, level);
          }}
        >
          {[...new Set([...levels, session.thinkingLevel ?? "off"])].map((level) => (
            <option key={level} value={level}>
              {thinkingLevelDisplayName(level, t)}
            </option>
          ))}
        </select>
      </label>
      {switching ? (
        <small role="status">
          {t(switching.state === "failed" ? "chat.modelSwitchFailed" : "chat.modelSwitchQueued")}
        </small>
      ) : null}
    </div>
  );
}
