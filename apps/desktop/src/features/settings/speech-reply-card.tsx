/**
 * Voice replies settings (host speech `synthesize` binding).
 *
 * A single settings card in the AI tab: pick a provider (custom API-key
 * provider) plus protocol, then the model id (e.g. `s3-pro-free`) and an
 * optional voice id (`reference_id`). Saving writes `settings.speech.synthesize`
 * and the chat play buttons appear on assistant replies. Clearing the
 * binding stops synthesis; playback buttons disappear.
 */

import type {
  AppSettings,
  SpeechBinding,
  SpeechProtocolInfo,
} from "@asterdesk/shared";
import { OAUTH_AUTH_KIND } from "@asterdesk/shared";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { Button, Input } from "../../components/ui";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { SettingsCard, SettingsRow } from "./primitives";

type Draft = {
  providerId: string;
  protocol: string;
  modelId: string;
  voice: string;
};

function draftFrom(binding: SpeechBinding | undefined): Draft {
  return {
    providerId: binding?.providerId ?? "",
    protocol: binding?.protocol ?? "",
    modelId: binding?.modelId ?? "",
    voice: binding?.voice ?? "",
  };
}

function bindingFromDraft(draft: Draft): SpeechBinding {
  const voice = draft.voice.trim();
  return {
    providerId: draft.providerId,
    modelId: draft.modelId.trim(),
    protocol: draft.protocol,
    ...(voice ? { voice } : {}),
  };
}

export function SpeechReplyCard({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const saved = settings.speech?.synthesize;
  const [draft, setDraft] = useState<Draft>(() => draftFrom(saved));
  // Read the live catalog so a provider created (or keyed) on another
  // Settings tab appears in the dropdown without reopening Settings.
  const catalogProviders = useAppStore((state) => state.providers);
  const providers = useMemo(
    () => catalogProviders.filter((provider) => provider.authKind !== OAUTH_AUTH_KIND),
    [catalogProviders],
  );
  const [protocols, setProtocols] = useState<SpeechProtocolInfo[]>([]);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<"idle" | "saved" | "failed">("idle");

  useEffect(() => {
    setDraft(draftFrom(settings.speech?.synthesize));
    setStatus("idle");
  }, [settings.speech?.synthesize]);

  useEffect(() => {
    let cancelled = false;
    void useAppStore
      .getState()
      .refreshProviders()
      .catch(() => {});
    void api
      .speechStatus()
      .then((result) => {
        if (cancelled) return;
        setProtocols(
          result.protocols.filter((protocol) => protocol.roles.includes("synthesize")),
        );
      })
      .catch(() => {
        if (!cancelled) setProtocols([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const providerOptions = useMemo(() => {
    const choices = providers.map((provider) => ({
      id: provider.id,
      label: provider.name,
    }));
    const options = [
      { id: "", label: t("settings.speechReplyProviderPlaceholder") },
      ...choices,
    ];
    if (draft.providerId && !choices.some((choice) => choice.id === draft.providerId)) {
      options.push({
        id: draft.providerId,
        label: t("settings.speechReplyProviderPlaceholder"),
      });
    }
    return options;
  }, [providers, draft.providerId, t]);

  const protocolOptions = useMemo(() => {
    const choices = protocols.map((protocol) => ({
      id: protocol.id,
      label: protocol.label,
    }));
    if (!choices.length) {
      return [
        { id: "fish_audio", label: "Fish Audio" },
        { id: "openai_audio", label: "OpenAI Audio" },
        { id: "openai_chat_audio", label: "Chat Completions Audio" },
      ];
    }
    if (draft.protocol && !choices.some((choice) => choice.id === draft.protocol)) {
      choices.push({ id: draft.protocol, label: draft.protocol });
    }
    return choices;
  }, [protocols, draft.protocol]);

  const nextBinding = bindingFromDraft(draft);
  const valid = Boolean(nextBinding.providerId && nextBinding.protocol && nextBinding.modelId);
  const changed =
    draft.providerId !== (saved?.providerId ?? "") ||
    draft.protocol !== (saved?.protocol ?? "") ||
    draft.modelId.trim() !== (saved?.modelId ?? "") ||
    draft.voice.trim() !== (saved?.voice ?? "");

  const update = (patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setStatus("idle");
  };

  const save = async () => {
    if (saving || !valid) return;
    setSaving(true);
    setStatus("idle");
    try {
      await saveSettings({
        speech: {
          ...(settings.speech ?? {}),
          synthesize: bindingFromDraft(draft),
        },
      });
      setStatus("saved");
    } catch {
      setStatus("failed");
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    if (saving || !saved) return;
    setSaving(true);
    setStatus("idle");
    try {
      const nextSpeech = { ...(settings.speech ?? {}) };
      delete nextSpeech.synthesize;
      await saveSettings({ speech: nextSpeech });
      setDraft(draftFrom(undefined));
      setStatus("saved");
    } catch {
      setStatus("failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard
      title={t("settings.speechReplyTitle")}
      description={
        providers.length
          ? t("settings.speechReplyDesc")
          : t("settings.speechReplyNoProviders")
      }
    >
      <SettingsRow title={t("settings.speechReplyProvider")}>
        <SettingsMenuSelect
          value={draft.providerId}
          label={t("settings.speechReplyProvider")}
          options={providerOptions}
          disabled={saving}
          onChange={(providerId) => update({ providerId })}
        />
      </SettingsRow>
      <SettingsRow title={t("settings.speechReplyProtocol")}>
        <SettingsMenuSelect
          value={draft.protocol}
          label={t("settings.speechReplyProtocol")}
          options={protocolOptions}
          disabled={saving}
          onChange={(protocol) => update({ protocol })}
        />
      </SettingsRow>
      <SettingsRow title={t("settings.speechReplyModel")}>
        <Input
          value={draft.modelId}
          aria-label={t("settings.speechReplyModel")}
          placeholder={t("settings.speechReplyModelPlaceholder")}
          disabled={saving}
          maxLength={256}
          onChange={(event) => update({ modelId: event.currentTarget.value })}
        />
      </SettingsRow>
      <SettingsRow title={t("settings.speechReplyVoice")}>
        <Input
          value={draft.voice}
          aria-label={t("settings.speechReplyVoice")}
          placeholder={t("settings.speechReplyVoicePlaceholder")}
          disabled={saving}
          maxLength={64}
          onChange={(event) => update({ voice: event.currentTarget.value })}
        />
      </SettingsRow>
      <div className="settings-panel-actions">
        <Button
          type="button"
          onClick={() => void save()}
          disabled={saving || !valid || !changed}
        >
          {saving ? t("common.saving") : t("common.save")}
        </Button>
        {saved ? (
          <Button
            variant="secondary"
            type="button"
            onClick={() => void clear()}
            disabled={saving}
          >
            {t("settings.speechReplyClear")}
          </Button>
        ) : null}
        {status === "saved" ? (
          <span className="settings-command-shell-state" role="status">
            {t("settings.speechReplySaved")}
          </span>
        ) : null}
        {status === "failed" ? (
          <span className="settings-command-shell-state error" role="alert">
            {t("settings.speechReplyFailed")}
          </span>
        ) : null}
      </div>
    </SettingsCard>
  );
}
