import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { parseAudioConfig, type AudioConfigPublic, type BuiltinSpeechProtocolId } from "@asterdesk/shared";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { Button, Input } from "../../components/ui";
import { api } from "../../lib/api";
import { SettingsCard, SettingsRow } from "./primitives";

const empty = { endpoint: "", apiKey: "", protocol: "fish_audio" as BuiltinSpeechProtocolId, modelId: "", voice: "" };
const draftFrom = (config: AudioConfigPublic | null) => config ? {
  endpoint: config.endpoint, protocol: config.protocol, modelId: config.modelId,
  voice: config.voice ?? "", apiKey: "",
} : empty;
export function SpeechReplyCard() {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(empty);
  const [saved, setSaved] = useState<AudioConfigPublic | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<"idle" | "saved" | "failed">("idle");
  useEffect(() => {
    let current = true;
    void api.getAudioConfig().then(config => {
      if (!current) return;
      setSaved(config);
      setDraft(draftFrom(config));
    }, () => { if (current) setStatus("failed"); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, []);
  const update = (patch: Partial<typeof empty>) => { setDraft(value => ({ ...value, ...patch })); setStatus("idle"); };
  let valid = false;
  try { parseAudioConfig(draft); valid = true; } catch { /* Keep incomplete edits local. */ }
  const persist = async (clear = false) => {
    if (saving || loading || (!clear && !valid)) return;
    setSaving(true);
    setStatus("idle");
    try {
      const config = await api.setAudioConfig(clear ? null : parseAudioConfig(draft));
      setSaved(config);
      setDraft(draftFrom(config));
      setStatus("saved");
    } catch { setStatus("failed"); }
    finally { setSaving(false); }
  };
  const disabled = loading || saving;
  return <SettingsCard title={t("settings.audioTitle")} description={t("settings.audioDesc")}>
    <SettingsRow title={t("settings.audioEndpoint")}>
      <Input aria-label={t("settings.audioEndpoint")} value={draft.endpoint} disabled={disabled} maxLength={2048}
        placeholder="https://api.fish.audio" onChange={event => update({ endpoint: event.currentTarget.value })} />
    </SettingsRow>
    <SettingsRow title={t("settings.apiKey")} description={t("settings.audioKeyHelp")}>
      <Input aria-label={t("settings.apiKey")} type="password" autoComplete="new-password" value={draft.apiKey}
        placeholder={saved?.hasKey ? t("settings.audioKeySaved") : ""} disabled={disabled} maxLength={8192}
        onChange={event => update({ apiKey: event.currentTarget.value })} />
    </SettingsRow>
    <SettingsRow title={t("settings.speechReplyProtocol")}>
      <SettingsMenuSelect value={draft.protocol} label={t("settings.speechReplyProtocol")} disabled={disabled}
        options={[{ id: "fish_audio", label: "Fish Audio" }, { id: "openai_audio", label: "OpenAI Audio" }, { id: "openai_chat_audio", label: "Chat Completions Audio" }]}
        onChange={protocol => update({ protocol: protocol as BuiltinSpeechProtocolId })} />
    </SettingsRow>
    <SettingsRow title={t("settings.speechReplyModel")}>
      <Input aria-label={t("settings.speechReplyModel")} value={draft.modelId} disabled={disabled} maxLength={256}
        onChange={event => update({ modelId: event.currentTarget.value })} />
    </SettingsRow>
    <SettingsRow title={t("settings.speechReplyVoice")}>
      <Input aria-label={t("settings.speechReplyVoice")} value={draft.voice} disabled={disabled} maxLength={64}
        onChange={event => update({ voice: event.currentTarget.value })} />
    </SettingsRow>
    <div className="settings-panel-actions">
      <Button disabled={disabled || !valid} onClick={() => void persist()}>{saving ? t("common.saving") : t("common.save")}</Button>
      {saved && <Button variant="secondary" disabled={disabled} onClick={() => void persist(true)}>{t("settings.speechReplyClear")}</Button>}
      {status === "saved" && <span role="status">{t("settings.speechReplySaved")}</span>}
      {status === "failed" && <span role="alert">{t("settings.speechReplyFailed")}</span>}
    </div>
  </SettingsCard>;
}
